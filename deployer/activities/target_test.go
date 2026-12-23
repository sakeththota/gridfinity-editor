package activities

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/worker"
)

const (
	repository = "ghcr.io/owner/app"
	digest     = "@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

// host returns Activities that run the real compose-deploy.sh against a fake
// docker: its "container" is the file running, and a pull takes pullTime.
func host(t *testing.T, running, pullTime string) (*Activities, func(string) string) {
	dir := t.TempDir()
	write := func(name, content string, mode os.FileMode) {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte(content), mode))
	}
	write("docker", `#!/bin/sh
case "$*" in
  "compose ps"*) [ -s running ] && echo id || true ;;
  "inspect"*) cat running ;;
  "image inspect"*) exit 1 ;;
  "compose pull"*) echo yes > pulling; exec sleep `+pullTime+` ;;
  "compose up"*) printf '%s' "$APP_IMAGE" > running ;;
esac
`, 0o755)
	write("running", running, 0o644)
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	script, err := filepath.Abs("../scripts/compose-deploy.sh")
	require.NoError(t, err)
	read := func(name string) string {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		return string(b)
	}
	return &Activities{ComposeScript: script, ComposeDir: dir, AllowedImage: repository}, read
}

func run(ctx context.Context, a *Activities, in ComposeInput) error {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestActivityEnvironment()
	env.SetTestTimeout(20 * time.Second)
	env.RegisterActivity(a)
	env.SetWorkerOptions(worker.Options{BackgroundActivityContext: ctx})
	_, err := env.ExecuteActivity(a.RunCompose, in)
	return err
}

func TestDeployThenRollback(t *testing.T) {
	a, read := host(t, "old", "0")
	require.NoError(t, run(t.Context(), a, ComposeInput{Action: "deploy", Image: repository + digest}))
	require.Equal(t, repository+digest, read("running"))
	require.Equal(t, "APP_IMAGE="+repository+digest+"\n", read(".env"))
	require.NoError(t, run(t.Context(), a, ComposeInput{Action: "rollback", Image: repository + digest}))
	require.Equal(t, "old", read("running"))
}

func TestTheHostRefusesWhatItDoesNotAllow(t *testing.T) {
	a, read := host(t, "old", "0")
	for _, image := range []string{
		"ghcr.io/owner/other" + digest,
		"ghcr.io/owner/app-two" + digest,
		repository + ":latest",
		repository + digest + "\nOTHER=1",
		"",
	} {
		requireType(t, "ImageNotAllowed", run(t.Context(), a, ComposeInput{Action: "deploy", Image: image}))
	}
	a.RequireApproval = true
	in := ComposeInput{Action: "deploy", Image: repository + digest}
	requireType(t, "ApprovalRequired", run(t.Context(), a, in))
	require.Equal(t, "old", read("running"))

	in.ApprovedBy = "me"
	require.NoError(t, run(t.Context(), a, in))
	require.Equal(t, in.Image, read("running"))
}

func TestCancellingDuringThePullSwitchesNothing(t *testing.T) {
	a, read := host(t, "old", "15")
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		for read("pulling") == "" {
			time.Sleep(10 * time.Millisecond)
		}
		cancel()
	}()
	start := time.Now()
	require.Error(t, run(ctx, a, ComposeInput{Action: "deploy", Image: repository + digest}))
	require.Less(t, time.Since(start), 10*time.Second, "it should not wait for the pull")
	require.Equal(t, "old", read("running"))
}

func TestARollbackWithNothingToGoBackToIsNotRetried(t *testing.T) {
	a, _ := host(t, repository+digest, "0")
	requireType(t, "NoPreviousImage", run(t.Context(), a, ComposeInput{Action: "rollback", Image: repository + digest}))
}

func requireType(t *testing.T, want string, err error) {
	t.Helper()
	var app *temporal.ApplicationError
	require.True(t, errors.As(err, &app), "%v", err)
	require.Equal(t, want, app.Type())
	require.True(t, app.NonRetryable())
}
