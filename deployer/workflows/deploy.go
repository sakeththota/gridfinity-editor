// Package workflows holds DeployWorkflow, which takes one release of the app
// through each target environment in order: optional approval, deploy, health
// check, soak, and a rollback if any of that fails.
//
// Workflow code must be deterministic: Temporal replays it from the start after
// a worker restart. Anything that touches the outside world lives in the
// activities package.
package workflows

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	"deployer/activities"
)

const (
	// TaskQueue is where release.yml starts DeployWorkflow.
	TaskQueue = "deployments"

	// ApproveUpdate approves or rejects the target that is waiting for approval.
	ApproveUpdate = "approve"
	// StatusQuery returns the current DeployStatus.
	StatusQuery = "status"

	// ModeActions runs each deploy and rollback as a GitHub Actions run of
	// deploy.yml and waits for it to finish.
	ModeActions = "actions"
	// ModeLocal runs scripts/compose-deploy.sh on the worker that polls the
	// target's task queue, for hosts GitHub's runners can't reach (a NAS, a
	// home server). That worker only makes outbound connections.
	ModeLocal = "local"

	actionDeploy   = "deploy"
	actionRollback = "rollback"
)

// acts names activities for ExecuteActivity. Its methods never run here.
var acts *activities.Activities

// Target is one environment. Targets are deployed in the order given.
type Target struct {
	Name string `json:"name"`
	// HealthURL must answer 2xx once the new version is up. Empty skips checks.
	HealthURL string `json:"health_url,omitempty"`
	// RequireApproval waits for the "approve" Update before deploying.
	RequireApproval bool `json:"require_approval,omitempty"`
	// TaskQueue sends this target's deploy and health-check activities to the
	// worker on that host. Empty means the workflow's own task queue.
	TaskQueue string `json:"task_queue,omitempty"`
}

// DeployRequest is the workflow input; release.yml builds it.
type DeployRequest struct {
	App       string `json:"app"`
	Repo      string `json:"repo"` // owner/name: holds deploy.yml, gets commit statuses
	CommitSHA string `json:"commit_sha"`
	// Image should be digest-pinned (ghcr.io/owner/app@sha256:...) so a retry
	// or a rollback never picks up a different build.
	Image string `json:"image"`
	// Mode is ModeActions (the default) or ModeLocal.
	Mode string `json:"mode,omitempty"`
	// Ref is the branch whose deploy.yml runs; default "main".
	Ref string `json:"ref,omitempty"`
	// DeployWorkflowFile defaults to "deploy.yml".
	DeployWorkflowFile string   `json:"deploy_workflow_file,omitempty"`
	Targets            []Target `json:"targets"`
	// ApprovalTimeout is how long a target waits for a decision; default "72h".
	ApprovalTimeout string `json:"approval_timeout,omitempty"`
	// SoakTime is how long to watch a healthy target before moving on:
	// default "2m", "0s" to skip.
	SoakTime string `json:"soak_time,omitempty"`
}

// Approval is the argument to the "approve" Update.
type Approval struct {
	Target  string `json:"target"`
	Approve bool   `json:"approve"`
	By      string `json:"by"`
	Note    string `json:"note,omitempty"`
}

// StepResult is what happened to one target.
type StepResult struct {
	Target string `json:"target"`
	// Outcome is deployed, rolled-back, failed, rejected or approval-timeout.
	Outcome string `json:"outcome"`
	RunURL  string `json:"run_url,omitempty"`
	Note    string `json:"note,omitempty"`
}

// DeployStatus is the workflow result and the answer to the "status" query.
type DeployStatus struct {
	Phase string       `json:"phase"`
	Image string       `json:"image"`
	Steps []StepResult `json:"steps"`
}

// DeployWorkflow rolls req.Image out to each target in turn. It stops at the
// first target that fails, is rejected, or times out waiting for approval.
func DeployWorkflow(ctx workflow.Context, req DeployRequest) (DeployStatus, error) {
	req = withDefaults(req)
	status := DeployStatus{Phase: "starting", Image: req.Image}
	if err := validate(req); err != nil {
		return status, temporal.NewNonRetryableApplicationError(err.Error(), "InvalidRequest", nil)
	}
	approvalTimeout, _ := time.ParseDuration(req.ApprovalTimeout) // checked by validate
	soak, _ := time.ParseDuration(req.SoakTime)

	// awaiting is the target waiting for approval; the Update sets decision.
	var awaiting string
	var decision *Approval

	err := workflow.SetQueryHandler(ctx, StatusQuery, func() (DeployStatus, error) {
		return status, nil
	})
	if err != nil {
		return status, err
	}
	err = workflow.SetUpdateHandlerWithOptions(ctx, ApproveUpdate,
		func(ctx workflow.Context, a Approval) (string, error) {
			decision = &a
			if a.Approve {
				return a.Target + " approved by " + a.By, nil
			}
			return a.Target + " " + rejection(a), nil
		},
		workflow.UpdateHandlerOptions{
			// Runs before the Update is written to history. It may read
			// workflow state but must not change it.
			Validator: func(ctx workflow.Context, a Approval) error {
				switch {
				case awaiting == "":
					return errors.New("no target is waiting for approval")
				case a.Target != awaiting:
					return fmt.Errorf("waiting for approval of %q, not %q", awaiting, a.Target)
				case decision != nil:
					return fmt.Errorf("%q has already been decided", awaiting)
				case a.By == "":
					return errors.New(`"by" is required`)
				}
				return nil
			},
		},
	)
	if err != nil {
		return status, err
	}

	for _, t := range req.Targets {
		if t.RequireApproval {
			awaiting, decision = t.Name, nil
			status.Phase = "awaiting approval for " + t.Name
			report(ctx, req, t, "pending", "waiting for approval")

			decided, err := workflow.AwaitWithTimeout(ctx, approvalTimeout, func() bool { return decision != nil })
			awaiting = ""
			if err != nil {
				return status, err // the workflow was cancelled
			}
			if !decided || !decision.Approve {
				step := StepResult{
					Target:  t.Name,
					Outcome: "approval-timeout",
					Note:    "no decision within " + approvalTimeout.String(),
				}
				if decided {
					step.Outcome, step.Note = "rejected", rejection(*decision)
				}
				report(ctx, req, t, "error", step.Note)
				status.Steps = append(status.Steps, step)
				status.Phase = "stopped before " + t.Name
				return status, nil
			}
		}

		step, err := deployTarget(ctx, req, t, soak, &status)
		status.Steps = append(status.Steps, step)
		if err != nil {
			status.Phase = "failed at " + t.Name
			return status, err
		}
	}

	status.Phase = "done"
	return status, nil
}

// deployTarget deploys, verifies and soaks one target, and rolls it back if any
// of that fails.
func deployTarget(ctx workflow.Context, req DeployRequest, t Target, soak time.Duration, status *DeployStatus) (StepResult, error) {
	status.Phase = "deploying " + t.Name
	report(ctx, req, t, "pending", "deploying "+shortImage(req.Image))

	runURL, err := runStep(ctx, req, t, actionDeploy)
	if err == nil {
		status.Phase = "verifying " + t.Name
		err = verify(ctx, t)
	}
	if err == nil && soak > 0 {
		status.Phase = "soaking " + t.Name
		if err = workflow.Sleep(ctx, soak); err == nil {
			err = verify(ctx, t)
		}
	}
	if err == nil {
		report(ctx, req, t, "success", "live: "+shortImage(req.Image))
		return StepResult{Target: t.Name, Outcome: "deployed", RunURL: runURL}, nil
	}

	// Compensate. Roll back even when the deploy step itself failed: it may
	// have switched the image before failing, and a rollback of an image that
	// never went live does nothing (see compose-deploy.sh). The disconnected
	// context lets the rollback finish if the workflow is being cancelled.
	workflow.GetLogger(ctx).Error("Deploy failed, rolling back", "target", t.Name, "error", err)
	status.Phase = "rolling back " + t.Name
	rbCtx, _ := workflow.NewDisconnectedContext(ctx)
	rbURL, rbErr := runStep(rbCtx, req, t, actionRollback)

	step := StepResult{Target: t.Name, Outcome: "rolled-back", RunURL: runURL, Note: err.Error()}
	if rbURL != "" {
		step.RunURL = rbURL
	}
	if rbErr != nil {
		step.Outcome = "failed"
		step.Note = fmt.Sprintf("%v; the rollback failed too: %v", err, rbErr)
	}
	report(rbCtx, req, t, "failure", step.Note)

	if temporal.IsCanceledError(err) {
		return step, err
	}
	return step, temporal.NewNonRetryableApplicationError(t.Name+": "+step.Note, "DeployFailed", err)
}

// runStep runs one deploy or rollback of target t and returns a link to the
// GitHub Actions run (empty in local mode).
func runStep(ctx workflow.Context, req DeployRequest, t Target, action string) (string, error) {
	if req.Mode == ModeLocal {
		lctx := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
			TaskQueue:           t.TaskQueue,
			StartToCloseTimeout: 20 * time.Minute,
			HeartbeatTimeout:    time.Minute,
			RetryPolicy:         &temporal.RetryPolicy{MaximumAttempts: 3},
		})
		var output string
		err := workflow.ExecuteActivity(lctx, acts.RunCompose, activities.ComposeInput{
			Action: action,
			Image:  req.Image,
		}).Get(ctx, &output)
		return "", err
	}

	// The dispatch ID goes into the run's name (run-name in deploy.yml), so a
	// retried dispatch can find a run that an earlier attempt already started.
	dispatchID := fmt.Sprintf("%s/%s/%s", workflow.GetInfo(ctx).WorkflowExecution.ID, t.Name, action)
	dctx := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout:    30 * time.Second,
		ScheduleToCloseTimeout: 5 * time.Minute,
	})
	var dispatched activities.DispatchResult
	err := workflow.ExecuteActivity(dctx, acts.DispatchDeploy, activities.DispatchInput{
		Repo:         req.Repo,
		WorkflowFile: req.DeployWorkflowFile,
		Ref:          req.Ref,
		DispatchID:   dispatchID,
		Inputs: map[string]string{
			"environment": t.Name,
			"image":       req.Image,
			"action":      action,
			"dispatch_id": dispatchID,
		},
	}).Get(ctx, &dispatched)
	if err != nil {
		return "", err
	}

	// AwaitRun polls the run and heartbeats. If the worker dies mid-poll, the
	// retry carries on polling the same run.
	actx := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout:    45 * time.Minute,
		ScheduleToCloseTimeout: time.Hour,
		HeartbeatTimeout:       time.Minute,
	})
	var run activities.RunResult
	err = workflow.ExecuteActivity(actx, acts.AwaitRun, activities.AwaitInput{
		Repo:  req.Repo,
		RunID: dispatched.RunID,
	}).Get(ctx, &run)
	if err != nil {
		return dispatched.RunURL, err
	}
	if run.Conclusion != "success" {
		return run.URL, fmt.Errorf("%s of %s: GitHub Actions run concluded %q", action, t.Name, run.Conclusion)
	}
	return run.URL, nil
}

// verify polls t.HealthURL until it answers 2xx, for up to five minutes.
func verify(ctx workflow.Context, t Target) error {
	if t.HealthURL == "" {
		return nil
	}
	vctx := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		TaskQueue:              t.TaskQueue,
		StartToCloseTimeout:    15 * time.Second,
		ScheduleToCloseTimeout: 5 * time.Minute,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 1.5,
			MaximumInterval:    30 * time.Second,
		},
	})
	return workflow.ExecuteActivity(vctx, acts.CheckHealth, t.HealthURL).Get(ctx, nil)
}

// report sets the deploy/<target> commit status on the released commit, so the
// rollout shows up next to the commit and its PR in GitHub. It's best effort: a
// GitHub hiccup here never fails a deploy.
func report(ctx workflow.Context, req DeployRequest, t Target, state, description string) {
	if req.Repo == "" || req.CommitSHA == "" {
		return
	}
	sctx := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: 30 * time.Second,
		RetryPolicy:         &temporal.RetryPolicy{MaximumAttempts: 3},
	})
	err := workflow.ExecuteActivity(sctx, acts.SetCommitStatus, activities.StatusInput{
		Repo:        req.Repo,
		SHA:         req.CommitSHA,
		Context:     "deploy/" + t.Name,
		State:       state,
		Description: description,
	}).Get(ctx, nil)
	if err != nil {
		workflow.GetLogger(ctx).Warn("Could not set commit status", "target", t.Name, "error", err)
	}
}

func withDefaults(r DeployRequest) DeployRequest {
	if r.Mode == "" {
		r.Mode = ModeActions
	}
	if r.Ref == "" {
		r.Ref = "main"
	}
	if r.DeployWorkflowFile == "" {
		r.DeployWorkflowFile = "deploy.yml"
	}
	if r.ApprovalTimeout == "" {
		r.ApprovalTimeout = "72h"
	}
	if r.SoakTime == "" {
		r.SoakTime = "2m"
	}
	return r
}

func validate(r DeployRequest) error {
	switch {
	case r.Image == "":
		return errors.New("image is required")
	case len(r.Targets) == 0:
		return errors.New("at least one target is required")
	case r.Mode != ModeActions && r.Mode != ModeLocal:
		return fmt.Errorf("mode must be %q or %q, got %q", ModeActions, ModeLocal, r.Mode)
	case r.Mode == ModeActions && r.Repo == "":
		return errors.New("repo is required in actions mode")
	}
	for _, t := range r.Targets {
		if t.Name == "" {
			return errors.New("every target needs a name")
		}
	}
	if _, err := time.ParseDuration(r.ApprovalTimeout); err != nil {
		return fmt.Errorf("approval_timeout: %w", err)
	}
	if _, err := time.ParseDuration(r.SoakTime); err != nil {
		return fmt.Errorf("soak_time: %w", err)
	}
	return nil
}

func rejection(a Approval) string {
	note := "rejected by " + a.By
	if a.Note != "" {
		note += ": " + a.Note
	}
	return note
}

// shortImage trims a digest-pinned reference for display, keeping 12 hex digits.
func shortImage(image string) string {
	if i := strings.LastIndex(image, "@sha256:"); i >= 0 && len(image) > i+20 {
		return image[:i+20]
	}
	return image
}
