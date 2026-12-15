package activities

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/google/go-github/v84/github"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/temporal"
)

// DispatchInput starts one run of a workflow_dispatch workflow (deploy.yml).
type DispatchInput struct {
	Repo         string            `json:"repo"`
	WorkflowFile string            `json:"workflow_file"`
	Ref          string            `json:"ref"`
	Inputs       map[string]string `json:"inputs"`
	// DispatchID must also appear in brackets in the run's name: deploy.yml
	// sets run-name to "... [<dispatch_id>]".
	DispatchID string `json:"dispatch_id"`
}

// DispatchResult identifies the run that DispatchDeploy started.
type DispatchResult struct {
	RunID  int64  `json:"run_id"`
	RunURL string `json:"run_url"`
}

// DispatchDeploy triggers deploy.yml and returns the new run's ID, which GitHub
// has included in the dispatch response since February 2026 when asked for
// with return_run_details.
//
// The dispatch endpoint has no idempotency key, so a retry after a lost
// response could start a second run. A retry therefore first looks for a run
// whose name carries the dispatch ID. (A run can take a moment to show up in
// the list, so the guard isn't perfect.)
func (a *Activities) DispatchDeploy(ctx context.Context, in DispatchInput) (DispatchResult, error) {
	if a.GitHub == nil {
		return DispatchResult{}, temporal.NewNonRetryableApplicationError(
			"this worker has no GitHub credentials", "MissingGitHubCredentials", nil)
	}
	owner, repo, err := splitRepo(in.Repo)
	if err != nil {
		return DispatchResult{}, err
	}

	if activity.GetInfo(ctx).Attempt > 1 {
		runs, resp, err := a.GitHub.Actions.ListWorkflowRunsByFileName(ctx, owner, repo, in.WorkflowFile,
			&github.ListWorkflowRunsOptions{
				Event:       "workflow_dispatch",
				ListOptions: github.ListOptions{PerPage: 50},
			})
		if err != nil {
			return DispatchResult{}, classify(resp, err)
		}
		for _, r := range runs.WorkflowRuns {
			if strings.Contains(r.GetDisplayTitle(), "["+in.DispatchID+"]") {
				return DispatchResult{RunID: r.GetID(), RunURL: r.GetHTMLURL()}, nil
			}
		}
	}

	inputs := make(map[string]any, len(in.Inputs))
	for k, v := range in.Inputs {
		inputs[k] = v
	}
	run, resp, err := a.GitHub.Actions.CreateWorkflowDispatchEventByFileName(ctx, owner, repo, in.WorkflowFile,
		github.CreateWorkflowDispatchEventRequest{
			Ref:              in.Ref,
			Inputs:           inputs,
			ReturnRunDetails: ptr(true),
		})
	if err != nil {
		return DispatchResult{}, classify(resp, err)
	}
	if run.GetWorkflowRunID() == 0 {
		// Retrying would start a duplicate run, so stop here.
		return DispatchResult{}, temporal.NewNonRetryableApplicationError(
			"GitHub accepted the dispatch but returned no run ID", "NoRunID", nil)
	}
	return DispatchResult{RunID: run.GetWorkflowRunID(), RunURL: run.GetHTMLURL()}, nil
}

// AwaitInput names the run to wait for.
type AwaitInput struct {
	Repo  string `json:"repo"`
	RunID int64  `json:"run_id"`
}

// RunResult is a finished GitHub Actions run. Conclusion is "success",
// "failure", "cancelled", "timed_out" and so on.
type RunResult struct {
	Conclusion string `json:"conclusion"`
	URL        string `json:"url"`
}

// AwaitRun polls a run until it finishes. It heartbeats on every poll, so
// Temporal notices a dead worker within the heartbeat timeout and retries the
// poll elsewhere. It returns the run whatever its conclusion: the workflow
// decides what a failed run means.
func (a *Activities) AwaitRun(ctx context.Context, in AwaitInput) (RunResult, error) {
	if a.GitHub == nil {
		return RunResult{}, temporal.NewNonRetryableApplicationError(
			"this worker has no GitHub credentials", "MissingGitHubCredentials", nil)
	}
	owner, repo, err := splitRepo(in.Repo)
	if err != nil {
		return RunResult{}, err
	}
	interval := a.PollInterval
	if interval <= 0 {
		interval = 15 * time.Second
	}

	for {
		run, resp, err := a.GitHub.Actions.GetWorkflowRunByID(ctx, owner, repo, in.RunID)
		if err != nil {
			return RunResult{}, classify(resp, err)
		}
		status, conclusion := run.GetStatus(), run.GetConclusion()
		// GitHub can report "failure" or "startup_failure" as a status with no
		// conclusion. Treat those as finished, or the poll would never end.
		if status == "failure" || status == "startup_failure" {
			if conclusion == "" {
				conclusion = "failure"
			}
			status = "completed"
		}
		if status == "completed" {
			return RunResult{Conclusion: conclusion, URL: run.GetHTMLURL()}, nil
		}

		activity.RecordHeartbeat(ctx, status)
		select {
		case <-ctx.Done():
			return RunResult{}, ctx.Err()
		case <-time.After(interval):
		}
	}
}

// StatusInput is one commit status.
type StatusInput struct {
	Repo        string `json:"repo"`
	SHA         string `json:"sha"`
	Context     string `json:"context"` // e.g. deploy/production
	State       string `json:"state"`   // pending, success, failure or error
	Description string `json:"description"`
}

// SetCommitStatus posts a commit status that links back to this workflow in the
// Temporal UI. Posting the same context again replaces the earlier status, so a
// retry is harmless.
func (a *Activities) SetCommitStatus(ctx context.Context, in StatusInput) error {
	if a.GitHub == nil {
		activity.GetLogger(ctx).Info("No GitHub credentials, skipping commit status",
			"context", in.Context, "state", in.State)
		return nil
	}
	owner, repo, err := splitRepo(in.Repo)
	if err != nil {
		return err
	}
	status := github.RepoStatus{
		State:       ptr(in.State),
		Context:     ptr(in.Context),
		Description: ptr(truncate(in.Description, 140)),
	}
	if link := a.workflowLink(ctx); link != "" {
		status.TargetURL = ptr(link)
	}
	if _, resp, err := a.GitHub.Repositories.CreateStatus(ctx, owner, repo, in.SHA, status); err != nil {
		return classify(resp, err)
	}
	return nil
}

// workflowLink points at the calling workflow run in the Temporal UI.
func (a *Activities) workflowLink(ctx context.Context) string {
	if a.TemporalUIURL == "" || a.Namespace == "" {
		return ""
	}
	wf := activity.GetInfo(ctx).WorkflowExecution
	return fmt.Sprintf("%s/namespaces/%s/workflows/%s/%s/history",
		strings.TrimRight(a.TemporalUIURL, "/"),
		url.PathEscape(a.Namespace), url.PathEscape(wf.ID), url.PathEscape(wf.RunID))
}
