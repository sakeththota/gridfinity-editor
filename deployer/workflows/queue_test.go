package workflows

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/testsuite"

	"deployer/activities"
)

// localEnv mocks the host. It records each compose run as "deploy v1", and
// health checks of a URL that contains "bad" fail.
func localEnv() (*testsuite.TestWorkflowEnvironment, *[]string) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.RegisterWorkflow(DeployWorkflow)
	runs := &[]string{}
	env.OnActivity(acts.SetCommitStatus, mock.Anything, mock.Anything).Return(nil)
	env.OnActivity(acts.CheckHealth, mock.Anything, mock.Anything).Return(
		func(_ context.Context, url string) error {
			if strings.Contains(url, "bad") {
				return errors.New("HTTP 502")
			}
			return nil
		})
	env.OnActivity(acts.RunCompose, mock.Anything, mock.Anything).Return(
		func(_ context.Context, in activities.ComposeInput) (string, error) {
			*runs = append(*runs, in.Action+" "+in.Image)
			return "ok", nil
		})
	return env, runs
}

func release(version string, t Target) DeployRequest {
	t.Name = "nas"
	return DeployRequest{App: "app", CommitSHA: "sha-" + version, Image: version, Mode: ModeLocal, Targets: []Target{t}}
}

func TestANewerReleaseStopsTheOneWaitingForApproval(t *testing.T) {
	env, runs := localEnv()
	gated := Target{RequireApproval: true}
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(ReleaseSignal, release("v1", gated)) }, 0)
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(ReleaseSignal, release("v2", gated)) }, 30*24*time.Hour)
	env.RegisterDelayedCallback(func() {
		err := env.UpdateWorkflowByID("deploy-app-sha-v2", ApproveUpdate, "approval", &testsuite.TestUpdateCallback{
			OnAccept:   func() {},
			OnReject:   func(err error) { t.Errorf("approval refused: %v", err) },
			OnComplete: func(any, error) {},
		}, Approval{Target: "nas", Approve: true, By: "me"})
		require.NoError(t, err)
	}, 60*24*time.Hour)

	env.ExecuteWorkflow(ReleaseQueueWorkflow, QueueState{})
	require.NoError(t, env.GetWorkflowError())
	require.Equal(t, []string{"deploy v2"}, *runs)
}

func TestReleasesDuringADeployWaitAndOnlyTheNewestRuns(t *testing.T) {
	env, runs := localEnv()
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(ReleaseSignal, release("v1", Target{})) }, 0)
	env.RegisterDelayedCallback(func() { // v1 is soaking for two minutes
		env.SignalWorkflow(ReleaseSignal, release("v2", Target{}))
		env.SignalWorkflow(ReleaseSignal, release("v3", Target{}))
		env.SignalWorkflow(ReleaseSignal, release("v3", Target{}))
	}, time.Minute)

	env.ExecuteWorkflow(ReleaseQueueWorkflow, QueueState{})
	require.NoError(t, env.GetWorkflowError())
	require.Equal(t, []string{"deploy v1", "deploy v3"}, *runs)
}

func TestAFailedReleaseDoesNotHoldUpTheNext(t *testing.T) {
	env, runs := localEnv()
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(ReleaseSignal, release("v1", Target{HealthURL: "http://bad"})) }, 0)
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(ReleaseSignal, release("v2", Target{HealthURL: "http://ok"})) }, time.Minute)

	env.ExecuteWorkflow(ReleaseQueueWorkflow, QueueState{})
	require.NoError(t, env.GetWorkflowError())
	require.Equal(t, []string{"deploy v1", "rollback v1", "deploy v2"}, *runs)
}

func TestAReleaseWithoutACommitIsIgnored(t *testing.T) {
	env, runs := localEnv()
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(ReleaseSignal, DeployRequest{App: "app", Image: "v1"}) }, 0)
	env.ExecuteWorkflow(ReleaseQueueWorkflow, QueueState{})
	require.NoError(t, env.GetWorkflowError())
	require.Empty(t, *runs)
}
