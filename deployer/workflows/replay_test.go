package workflows

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/worker"
)

// Replays recorded rollouts on the current code. If one fails, a rollout that is
// in the same state when the worker is updated would get stuck: guard the change
// with workflow.GetVersion instead of recording the history again.
//
// before-queue-*.json were recorded on the code from before ReleaseQueueWorkflow.
// To add one: temporal workflow show --workflow-id <id> --output json
func TestRecordedRolloutsStillReplay(t *testing.T) {
	files, err := filepath.Glob("testdata/*.json")
	require.NoError(t, err)
	require.NotEmpty(t, files)
	for _, file := range files {
		t.Run(filepath.Base(file), func(t *testing.T) {
			replayer := worker.NewWorkflowReplayer()
			replayer.RegisterWorkflow(ReleaseQueueWorkflow)
			replayer.RegisterWorkflow(DeployWorkflow)
			require.NoError(t, replayer.ReplayWorkflowHistoryFromJSONFile(nil, file))
		})
	}
}
