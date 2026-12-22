package workflows

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"

	"deployer/activities"
)

func request(targets ...Target) DeployRequest {
	return DeployRequest{
		App:       "gridfinity-editor",
		Repo:      "owner/gridfinity-editor",
		CommitSHA: "0123456789abcdef0123456789abcdef01234567",
		Image:     "ghcr.io/owner/gridfinity-editor@sha256:0123456789abcdef0123456789abcdef",
		Targets:   targets,
	}
}

// newEnv mocks the GitHub side of actions mode. It records every dispatch, and
// every GitHub Actions run it hands back succeeds.
func newEnv() (*testsuite.TestWorkflowEnvironment, *[]activities.DispatchInput) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	dispatched := &[]activities.DispatchInput{}

	env.OnActivity(acts.SetCommitStatus, mock.Anything, mock.Anything).Return(nil)
	env.OnActivity(acts.DispatchDeploy, mock.Anything, mock.Anything).Return(
		func(_ context.Context, in activities.DispatchInput) (activities.DispatchResult, error) {
			*dispatched = append(*dispatched, in)
			return activities.DispatchResult{RunID: int64(len(*dispatched)), RunURL: "https://github.com/run"}, nil
		})
	env.OnActivity(acts.AwaitRun, mock.Anything, mock.Anything).Return(
		activities.RunResult{Conclusion: "success", URL: "https://github.com/run"}, nil)
	return env, dispatched
}

func approve(env *testsuite.TestWorkflowEnvironment, a Approval, cb *testsuite.TestUpdateCallback) {
	env.UpdateWorkflow(ApproveUpdate, "update-"+a.Target, cb, a)
}

func TestStagingThenProductionAfterApproval(t *testing.T) {
	env, dispatched := newEnv()
	env.OnActivity(acts.CheckHealth, mock.Anything, mock.Anything).Return(nil)

	accepted := false
	env.RegisterDelayedCallback(func() {
		approve(env, Approval{Target: "production", Approve: true, By: "saketh"}, &testsuite.TestUpdateCallback{
			OnAccept:   func() { accepted = true },
			OnReject:   func(err error) { t.Errorf("approval rejected: %v", err) },
			OnComplete: func(any, error) {},
		})
	}, time.Hour) // staging is done and soaked well before this

	env.ExecuteWorkflow(DeployWorkflow, request(
		Target{Name: "staging", HealthURL: "https://staging.example.com/api/health"},
		Target{Name: "production", HealthURL: "https://example.com/api/health", RequireApproval: true},
	))

	require.True(t, env.IsWorkflowCompleted())
	require.NoError(t, env.GetWorkflowError())
	require.True(t, accepted)

	var status DeployStatus
	require.NoError(t, env.GetWorkflowResult(&status))
	require.Equal(t, "done", status.Phase)
	require.Len(t, status.Steps, 2)
	require.Equal(t, "deployed", status.Steps[1].Outcome)

	require.Len(t, *dispatched, 2)
	require.Equal(t, "staging", (*dispatched)[0].Inputs["environment"])
	require.Equal(t, "production", (*dispatched)[1].Inputs["environment"])
}

func TestRollsBackWhenTheHealthCheckKeepsFailing(t *testing.T) {
	env, dispatched := newEnv()
	env.OnActivity(acts.CheckHealth, mock.Anything, mock.Anything).Return(errors.New("HTTP 502"))

	env.ExecuteWorkflow(DeployWorkflow, request(
		Target{Name: "production", HealthURL: "https://example.com/api/health"},
	))

	require.True(t, env.IsWorkflowCompleted())
	err := env.GetWorkflowError()
	require.Error(t, err)
	var appErr *temporal.ApplicationError
	require.True(t, errors.As(err, &appErr))
	require.Equal(t, "DeployFailed", appErr.Type())

	require.Len(t, *dispatched, 2)
	require.Equal(t, "deploy", (*dispatched)[0].Inputs["action"])
	require.Equal(t, "rollback", (*dispatched)[1].Inputs["action"])
}

func TestRejectionStopsBeforeTheTarget(t *testing.T) {
	env, dispatched := newEnv()
	env.RegisterDelayedCallback(func() {
		approve(env, Approval{Target: "production", Approve: false, By: "saketh", Note: "not today"},
			&testsuite.TestUpdateCallback{
				OnAccept:   func() {},
				OnReject:   func(err error) { t.Errorf("rejection itself was refused: %v", err) },
				OnComplete: func(any, error) {},
			})
	}, time.Minute)

	env.ExecuteWorkflow(DeployWorkflow, request(Target{Name: "production", RequireApproval: true}))

	require.True(t, env.IsWorkflowCompleted())
	require.NoError(t, env.GetWorkflowError())
	var status DeployStatus
	require.NoError(t, env.GetWorkflowResult(&status))
	require.Equal(t, "rejected", status.Steps[0].Outcome)
	require.Equal(t, "rejected by saketh: not today", status.Steps[0].Note)
	require.Empty(t, *dispatched)
}

func TestApprovalForTheWrongTargetIsRefused(t *testing.T) {
	env, dispatched := newEnv()
	var refused error
	env.RegisterDelayedCallback(func() {
		approve(env, Approval{Target: "staging", Approve: true, By: "saketh"}, &testsuite.TestUpdateCallback{
			OnAccept:   func() { t.Error("approval for the wrong target was accepted") },
			OnReject:   func(err error) { refused = err },
			OnComplete: func(any, error) {},
		})
	}, time.Minute)
	// The refusal changes nothing: it goes on waiting, however long that takes.
	env.RegisterDelayedCallback(func() {
		approve(env, Approval{Target: "production", Approve: true, By: "saketh"}, &testsuite.TestUpdateCallback{
			OnAccept:   func() {},
			OnReject:   func(err error) { t.Errorf("approval refused: %v", err) },
			OnComplete: func(any, error) {},
		})
	}, 90*24*time.Hour)

	env.ExecuteWorkflow(DeployWorkflow, request(Target{Name: "production", RequireApproval: true}))

	require.Error(t, refused)
	var status DeployStatus
	require.NoError(t, env.GetWorkflowResult(&status))
	require.Equal(t, "deployed", status.Steps[0].Outcome)
	require.Len(t, *dispatched, 1)
}

func TestARolloutFromBeforeTheChangeKeepsItsTimer(t *testing.T) {
	env, dispatched := newEnv()
	env.OnGetVersion("wait-without-timeout", workflow.DefaultVersion, workflow.Version(1)).Return(workflow.DefaultVersion)

	env.ExecuteWorkflow(DeployWorkflow, request(Target{Name: "production", RequireApproval: true}))

	var status DeployStatus
	require.NoError(t, env.GetWorkflowResult(&status))
	require.Equal(t, "approval-timeout", status.Steps[0].Outcome)
	require.Empty(t, *dispatched)
}

func TestLocalModeRunsComposeInsteadOfGitHubActions(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.OnActivity(acts.SetCommitStatus, mock.Anything, mock.Anything).Return(nil)
	env.OnActivity(acts.CheckHealth, mock.Anything, mock.Anything).Return(nil)
	var actions []string
	env.OnActivity(acts.RunCompose, mock.Anything, mock.Anything).Return(
		func(_ context.Context, in activities.ComposeInput) (string, error) {
			actions = append(actions, in.Action)
			return "ok", nil
		})

	req := request(Target{Name: "nas", HealthURL: "http://127.0.0.1:8080/api/health"})
	req.Mode = ModeLocal
	env.ExecuteWorkflow(DeployWorkflow, req)

	require.True(t, env.IsWorkflowCompleted())
	require.NoError(t, env.GetWorkflowError())
	require.Equal(t, []string{"deploy"}, actions)
}
