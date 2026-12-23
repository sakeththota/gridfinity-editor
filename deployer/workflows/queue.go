package workflows

import (
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/workflow"
)

const (
	// ReleaseSignal hands one DeployRequest to an app's ReleaseQueueWorkflow.
	// release.yml sends it with signal-with-start, so the queue only exists
	// while there is something to roll out.
	ReleaseSignal = "release"
	// QueueQuery returns the current QueueStatus.
	QueueQuery = "queue"
)

// QueueState is the input of ReleaseQueueWorkflow. release.yml passes {}; only
// Continue-As-New fills it in.
type QueueState struct {
	Next *DeployRequest `json:"next,omitempty"`
}

// QueueStatus is the answer to the "queue" query: the commits being rolled out
// now and next.
type QueueStatus struct {
	Current string `json:"current,omitempty"`
	Next    string `json:"next,omitempty"`
}

// ReleaseQueueWorkflow rolls out one app's releases one at a time, always the
// newest next. There is one per app (workflow ID release-queue-<app>), which is
// what stops two releases from interleaving on the same target.
//
// Each release runs as a child DeployWorkflow with the ID deploy-<app>-<sha>. A
// newer release replaces one that hasn't started, and stops one that is still
// waiting for approval. A deploy already under way finishes first.
func ReleaseQueueWorkflow(ctx workflow.Context, state QueueState) error {
	var current *DeployRequest
	next := state.Next
	err := workflow.SetQueryHandler(ctx, QueueQuery, func() (QueueStatus, error) {
		return QueueStatus{Current: commit(current), Next: commit(next)}, nil
	})
	if err != nil {
		return err
	}

	releases := workflow.GetSignalChannel(ctx, ReleaseSignal)
	// take makes r the next release. It reports whether r is news: a repeat of
	// the commit that is already next, or rolling out with nothing newer
	// behind it, is not.
	take := func(r DeployRequest) bool {
		switch {
		case r.App == "" || r.CommitSHA == "":
			workflow.GetLogger(ctx).Error("Ignoring a release without app or commit_sha", "image", r.Image)
			return false
		case next == nil && r.CommitSHA == commit(current), r.CommitSHA == commit(next):
			return false
		}
		replaced := next
		next = &r
		if replaced != nil {
			for _, t := range replaced.Targets {
				report(ctx, *replaced, t, "error", supersededBy(r.CommitSHA))
			}
		}
		return true
	}

	for {
		var r DeployRequest
		for releases.ReceiveAsync(&r) {
			take(r)
			r = DeployRequest{}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if next == nil {
			// Nothing blocks between the empty channel and this return, so a
			// release that arrives right now isn't lost: Temporal hands it to
			// this run, or signal-with-start begins a new one.
			return nil
		}
		if workflow.GetInfo(ctx).GetContinueAsNewSuggested() {
			return workflow.NewContinueAsNewError(ctx, ReleaseQueueWorkflow, QueueState{Next: next})
		}

		current, next = next, nil
		child := workflow.ExecuteChildWorkflow(workflow.WithChildOptions(ctx, workflow.ChildWorkflowOptions{
			WorkflowID: "deploy-" + current.App + "-" + current.CommitSHA,
			// Cancelling or terminating the queue cancels the rollout, which
			// rolls back whatever it was in the middle of.
			ParentClosePolicy:   enumspb.PARENT_CLOSE_POLICY_REQUEST_CANCEL,
			WaitForCancellation: true,
		}), DeployWorkflow, *current)

		for current != nil {
			var arrived *DeployRequest
			workflow.NewSelector(ctx).
				AddFuture(child, func(f workflow.Future) {
					// A failed rollout has already rolled itself back and
					// reported that. It must not hold up the next release.
					if err := f.Get(ctx, nil); err != nil {
						workflow.GetLogger(ctx).Warn("Rollout failed", "commit", current.CommitSHA, "error", err)
					}
					current = nil
				}).
				AddReceive(releases, func(c workflow.ReceiveChannel, _ bool) {
					arrived = &DeployRequest{}
					c.Receive(ctx, arrived)
				}).
				Select(ctx)
			if arrived != nil && take(*arrived) {
				// The rollout only acts on this while it waits for approval.
				// The signal fails if it has just finished, which is fine.
				_ = child.SignalChildWorkflow(ctx, SupersedeSignal, next.CommitSHA).Get(ctx, nil)
			}
		}
	}
}

func commit(r *DeployRequest) string {
	if r == nil {
		return ""
	}
	return r.CommitSHA
}

func supersededBy(sha string) string {
	return "superseded by " + sha[:min(len(sha), 12)]
}
