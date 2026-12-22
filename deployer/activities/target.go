package activities

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"syscall"
	"time"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/temporal"
)

// CheckHealth returns nil if url answers 2xx. DeployWorkflow retries it with
// backoff until the target is healthy or its verification window runs out.
func (a *Activities) CheckHealth(ctx context.Context, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return temporal.NewNonRetryableApplicationError(err.Error(), "InvalidInput", nil)
	}
	client := a.HTTP
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("GET %s: %w", url, err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Errorf("GET %s: HTTP %d", url, resp.StatusCode)
	}
	return nil
}

// ComposeInput is one run of scripts/compose-deploy.sh.
type ComposeInput struct {
	Action string `json:"action"` // deploy or rollback
	Image  string `json:"image"`
	// ApprovedBy is who approved this deploy, or empty if nobody was asked.
	ApprovedBy string `json:"approved_by,omitempty"`
}

var digestPattern = regexp.MustCompile(`^@sha256:[0-9a-f]{64}$`)

// allowed applies this host's own rules to a deploy. The image and the approval
// come from the release, so whoever can start a workflow chooses them; what may
// run on this host is decided here.
func (a *Activities) allowed(in ComposeInput) error {
	digest, ok := strings.CutPrefix(in.Image, a.AllowedImage)
	if a.AllowedImage == "" || !ok || !digestPattern.MatchString(digest) {
		return temporal.NewNonRetryableApplicationError(
			fmt.Sprintf("this host only deploys %s@sha256:..., got %q (ALLOWED_IMAGE on the worker)", a.AllowedImage, in.Image),
			"ImageNotAllowed", nil)
	}
	if a.RequireApproval && in.ApprovedBy == "" {
		return temporal.NewNonRetryableApplicationError(
			"this host only deploys approved releases: set require_approval on the target in DEPLOY_TARGETS (REQUIRE_APPROVAL on the worker)",
			"ApprovalRequired", nil)
	}
	return nil
}

// RunCompose runs compose-deploy.sh on this worker's own host: local mode, for
// targets GitHub's runners can't reach. The script is safe to repeat. Deploying
// the image that's already running, or rolling back an image that never went
// live, does nothing. It returns the tail of the script's output.
//
// Cancelling it stops the script while it pulls the image. Once the script has
// begun to replace the container it finishes that first, so the app is never
// left half switched, and the workflow then rolls back.
func (a *Activities) RunCompose(ctx context.Context, in ComposeInput) (string, error) {
	if a.ComposeScript == "" || a.ComposeDir == "" {
		return "", temporal.NewNonRetryableApplicationError(
			"set COMPOSE_SCRIPT and COMPOSE_DIR on the worker that runs local deploys", "MissingComposeConfig", nil)
	}
	if in.Action == "deploy" {
		if err := a.allowed(in); err != nil {
			return "", err
		}
	}
	service := a.ComposeService
	if service == "" {
		service = "app"
	}

	cmd := exec.CommandContext(ctx, "/bin/sh", a.ComposeScript, in.Action, in.Image, service)
	cmd.Dir = a.ComposeDir
	// SIGTERM, not the default SIGKILL, so the script can choose where to stop.
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 2 * time.Minute
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("start compose-deploy.sh: %w", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	// A docker pull can take a while. Heartbeat so a dead worker is noticed
	// within the heartbeat timeout, not the full start-to-close timeout.
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	for {
		select {
		case err := <-done:
			output := lastBytes(out.String(), 4000)
			if err != nil && ctx.Err() != nil {
				activity.GetLogger(ctx).Info("compose-deploy.sh stopped", "action", in.Action, "output", output)
				return output, ctx.Err()
			}
			var exit *exec.ExitError
			if errors.As(err, &exit) && exit.ExitCode() == exitNoPrevious {
				return output, temporal.NewNonRetryableApplicationError(output, "NoPreviousImage", err)
			}
			if err != nil {
				return output, fmt.Errorf("compose-deploy.sh %s: %w\n%s", in.Action, err, output)
			}
			activity.GetLogger(ctx).Info("compose-deploy.sh finished", "action", in.Action, "output", output)
			return output, nil
		case <-tick.C:
			activity.RecordHeartbeat(ctx, in.Action)
		}
	}
}

// exitNoPrevious is compose-deploy.sh's exit code for a rollback with nothing to
// go back to, which no retry will fix.
const exitNoPrevious = 3

func lastBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}
