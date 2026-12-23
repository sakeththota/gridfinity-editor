// Package activities holds everything DeployWorkflow does to the outside world:
// GitHub API calls, health checks and docker compose. Temporal retries failed
// activities, so each one is safe to run more than once.
package activities

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/go-github/v84/github"
	"go.temporal.io/sdk/temporal"
)

// Activities is registered on the worker. The worker sets the fields once at
// startup; activities only read them.
type Activities struct {
	// GitHub is nil when the worker has no GitHub credentials. Commit statuses
	// are then skipped and actions mode fails fast.
	GitHub *github.Client
	// HTTP makes the health checks.
	HTTP *http.Client
	// TemporalUIURL and Namespace build the link on each commit status, for
	// example https://cloud.temporal.io and myns.a1b2c. An empty URL: no link.
	TemporalUIURL string
	Namespace     string
	// PollInterval is how often AwaitRun checks a GitHub Actions run (15s).
	PollInterval time.Duration

	// Local mode only: run ComposeScript from ComposeDir for ComposeService.
	ComposeScript  string
	ComposeDir     string
	ComposeService string
	// AllowedImage is the one image repository RunCompose may deploy, for
	// example ghcr.io/owner/app. RequireApproval refuses deploys that nobody
	// approved, whatever the release asked for.
	AllowedImage    string
	RequireApproval bool
}

func splitRepo(full string) (string, string, error) {
	owner, name, ok := strings.Cut(full, "/")
	if !ok || owner == "" || name == "" || strings.Contains(name, "/") {
		msg := fmt.Sprintf("repo must look like owner/name, got %q", full)
		return "", "", temporal.NewNonRetryableApplicationError(msg, "InvalidInput", nil)
	}
	return owner, name, nil
}

// classify turns a GitHub API error into a retry decision. Client errors (a bad
// input, a missing workflow file, no permission) won't fix themselves, so they
// fail the activity at once. Rate limits, 5xx and network errors are retried.
func classify(resp *github.Response, err error) error {
	var rateLimited *github.RateLimitError
	var secondary *github.AbuseRateLimitError
	if errors.As(err, &rateLimited) || errors.As(err, &secondary) {
		return err
	}
	if resp != nil && resp.Response != nil {
		code := resp.StatusCode
		if code >= 400 && code < 500 && code != http.StatusTooManyRequests {
			return temporal.NewNonRetryableApplicationError(err.Error(), fmt.Sprintf("GitHubHTTP%d", code), err)
		}
	}
	return err
}

// truncate shortens s to at most n characters.
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}

func ptr[T any](v T) *T { return &v }
