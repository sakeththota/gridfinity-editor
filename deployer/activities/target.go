package activities

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os/exec"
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
}

// RunCompose runs compose-deploy.sh on this worker's own host: local mode, for
// targets GitHub's runners can't reach. The script is safe to repeat. Deploying
// the image that's already running, or rolling back an image that never went
// live, does nothing. It returns the tail of the script's output.
func (a *Activities) RunCompose(ctx context.Context, in ComposeInput) (string, error) {
	if a.ComposeScript == "" || a.ComposeDir == "" {
		return "", temporal.NewNonRetryableApplicationError(
			"set COMPOSE_SCRIPT and COMPOSE_DIR on the worker that runs local deploys", "MissingComposeConfig", nil)
	}
	service := a.ComposeService
	if service == "" {
		service = "app"
	}

	cmd := exec.CommandContext(ctx, "/bin/sh", a.ComposeScript, in.Action, in.Image, service)
	cmd.Dir = a.ComposeDir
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

func lastBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}
