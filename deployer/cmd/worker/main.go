// Command worker runs the deployer: DeployWorkflow and its activities.
//
// It is configured from the environment (see README.md):
//
//	TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE, TEMPORAL_API_KEY  where to connect
//	TEMPORAL_UI_URL                                         base of the links on commit statuses
//	TASK_QUEUE                                              default "deployments"
//	GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, and GITHUB_APP_PRIVATE_KEY or
//	GITHUB_APP_PRIVATE_KEY_FILE                             GitHub App credentials (preferred)
//	GITHUB_TOKEN                                            or a fine-grained token
//	COMPOSE_DIR, COMPOSE_SERVICE, COMPOSE_SCRIPT            local mode only
//	ALLOWED_IMAGE                                           local mode: the image repository this host may deploy
//	REQUIRE_APPROVAL                                        local mode: "true" refuses unapproved deploys
package main

import (
	"crypto/tls"
	"errors"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/bradleyfalzon/ghinstallation/v2"
	"github.com/google/go-github/v84/github"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"deployer/activities"
	"deployer/workflows"
)

func main() {
	opts := client.Options{
		HostPort:  env("TEMPORAL_ADDRESS", "localhost:7233"),
		Namespace: env("TEMPORAL_NAMESPACE", "default"),
	}
	uiURL := env("TEMPORAL_UI_URL", "http://localhost:8233")
	if key := os.Getenv("TEMPORAL_API_KEY"); key != "" {
		// Temporal Cloud with an API key: TLS plus the key as a bearer credential.
		opts.ConnectionOptions = client.ConnectionOptions{TLS: &tls.Config{}}
		opts.Credentials = client.NewAPIKeyStaticCredentials(key)
		uiURL = env("TEMPORAL_UI_URL", "https://cloud.temporal.io")
	}
	composeDir, allowedImage := os.Getenv("COMPOSE_DIR"), os.Getenv("ALLOWED_IMAGE")
	if composeDir != "" && allowedImage == "" {
		log.Fatalln("Set ALLOWED_IMAGE to the image this host may deploy, for example ghcr.io/you/app")
	}
	requireApproval, err := strconv.ParseBool(env("REQUIRE_APPROVAL", "false"))
	if err != nil {
		log.Fatalln("REQUIRE_APPROVAL must be true or false:", err)
	}

	c := dialUntilUp(opts)
	defer c.Close()

	gh, err := githubClient()
	if err != nil {
		log.Fatalln("GitHub credentials:", err)
	}
	if gh == nil {
		log.Println("No GitHub credentials: commit statuses are off and actions mode will fail. Fine for local mode.")
	}

	taskQueue := env("TASK_QUEUE", workflows.TaskQueue)
	w := worker.New(c, taskQueue, worker.Options{
		// On shutdown, let a container switch in progress finish.
		// docker-compose.deployer.yml's stop_grace_period must be longer.
		WorkerStopTimeout: time.Minute,
	})
	w.RegisterWorkflow(workflows.ReleaseQueueWorkflow)
	w.RegisterWorkflow(workflows.DeployWorkflow)
	w.RegisterActivity(&activities.Activities{
		GitHub:          gh,
		HTTP:            &http.Client{Timeout: 10 * time.Second},
		TemporalUIURL:   uiURL,
		Namespace:       opts.Namespace,
		ComposeScript:   env("COMPOSE_SCRIPT", "/usr/local/share/deployer/compose-deploy.sh"),
		ComposeDir:      composeDir,
		ComposeService:  env("COMPOSE_SERVICE", "app"),
		AllowedImage:    allowedImage,
		RequireApproval: requireApproval,
	})

	log.Printf("Deployer worker polling task queue %q in namespace %q", taskQueue, opts.Namespace)
	if err := w.Run(worker.InterruptCh()); err != nil {
		log.Fatalln("worker stopped:", err)
	}
}

// dialUntilUp keeps trying to reach Temporal while the network isn't there
// yet (the NAS just booted, the internet is down, Temporal Cloud is briefly
// unreachable), so the worker waits instead of exiting. It logs the first
// failure and then about every ten minutes, not every attempt. A refused API
// key or namespace is not something waiting fixes, so that exits at once.
func dialUntilUp(opts client.Options) client.Client {
	wait, lastLog := 5*time.Second, time.Time{}
	for {
		c, err := client.Dial(opts)
		if err == nil {
			log.Printf("Connected to Temporal at %s", opts.HostPort)
			return c
		}
		if permanentDialError(err) {
			log.Fatalf("Temporal at %s refused the connection (check TEMPORAL_API_KEY and TEMPORAL_NAMESPACE): %v", opts.HostPort, err)
		}
		if time.Since(lastLog) > 10*time.Minute {
			log.Printf("Temporal at %s isn't reachable yet, will keep trying: %v", opts.HostPort, err)
			lastLog = time.Now()
		}
		time.Sleep(wait)
		if wait < time.Minute {
			wait *= 2
		}
	}
}

// permanentDialError reports errors that retrying won't fix: a bad or
// expired API key, a key without access to the namespace, or a namespace
// that doesn't exist.
func permanentDialError(err error) bool {
	var denied *serviceerror.PermissionDenied
	var notFound *serviceerror.NamespaceNotFound
	if errors.As(err, &denied) || errors.As(err, &notFound) {
		return true
	}
	switch status.Code(errors.Unwrap(err)) {
	case codes.Unauthenticated, codes.PermissionDenied:
		return true
	}
	return status.Code(err) == codes.Unauthenticated || status.Code(err) == codes.PermissionDenied
}

// githubClient prefers a GitHub App: its installation tokens are short-lived and
// scoped to the repos the app is installed on. It falls back to a fine-grained
// personal token, and returns nil, nil when neither is configured.
func githubClient() (*github.Client, error) {
	if appID := os.Getenv("GITHUB_APP_ID"); appID != "" {
		id, err := strconv.ParseInt(appID, 10, 64)
		if err != nil {
			return nil, errors.New("GITHUB_APP_ID must be a number")
		}
		inst, err := strconv.ParseInt(os.Getenv("GITHUB_APP_INSTALLATION_ID"), 10, 64)
		if err != nil {
			return nil, errors.New("GITHUB_APP_INSTALLATION_ID must be a number")
		}
		var tr *ghinstallation.Transport
		if file := os.Getenv("GITHUB_APP_PRIVATE_KEY_FILE"); file != "" {
			tr, err = ghinstallation.NewKeyFromFile(http.DefaultTransport, id, inst, file)
		} else {
			tr, err = ghinstallation.New(http.DefaultTransport, id, inst, []byte(os.Getenv("GITHUB_APP_PRIVATE_KEY")))
		}
		if err != nil {
			return nil, err
		}
		return github.NewClient(&http.Client{Transport: tr, Timeout: 30 * time.Second}), nil
	}
	if token := os.Getenv("GITHUB_TOKEN"); token != "" {
		return github.NewClient(&http.Client{
			Transport: bearer{token: token, base: http.DefaultTransport},
			Timeout:   30 * time.Second,
		}), nil
	}
	return nil, nil
}

// bearer adds a token to every GitHub API request.
type bearer struct {
	token string
	base  http.RoundTripper
}

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+b.token)
	return b.base.RoundTrip(r)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
