package repository

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestGitHubReleaseClientPrivateAssets(t *testing.T) {
	for _, token := range []string{"", "test-private-token"} {
		t.Run("token_"+token, func(t *testing.T) {
			t.Setenv("UPDATE_GITHUB_TOKEN", token)
			client, ok := NewGitHubReleaseClient("", false).(*githubReleaseClient)
			require.True(t, ok)
			var calls int
			transport := githubReleaseRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				calls++
				require.Equal(t, "application/octet-stream", req.Header.Get("Accept"))
				require.Equal(t, "Sub2API-Updater", req.Header.Get("User-Agent"))
				wantAuth := ""
				if token != "" {
					wantAuth = "Bearer " + token
				}
				require.Equal(t, wantAuth, req.Header.Get("Authorization"))
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header),
					Body: io.NopCloser(strings.NewReader("asset-body")), Request: req}, nil
			})
			client.httpClient.Transport = transport
			client.downloadHTTPClient.Transport = transport
			assetURL := "https://api.github.com/repos/kibght/sub2aouter/releases/assets/123"
			dest := filepath.Join(t.TempDir(), "archive.tar.gz")
			require.NoError(t, client.DownloadFile(context.Background(), assetURL, dest, 100))
			body, err := os.ReadFile(dest)
			require.NoError(t, err)
			require.Equal(t, "asset-body", string(body))
			body, err = client.FetchChecksumFile(context.Background(), assetURL)
			require.NoError(t, err)
			require.Equal(t, "asset-body", string(body))
			require.Equal(t, 2, calls)
		})
	}
}

func TestGitHubReleaseClientAssetRedirects(t *testing.T) {
	for _, download := range []bool{false, true} {
		name := "checksum"
		if download {
			name = "archive"
		}
		t.Run(name, func(t *testing.T) {
			t.Setenv("UPDATE_GITHUB_TOKEN", "test-private-token")
			client, ok := NewGitHubReleaseClient("", false).(*githubReleaseClient)
			require.True(t, ok)
			var hosts []string
			transport := githubReleaseRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				hosts = append(hosts, req.URL.Host)
				resp := &http.Response{StatusCode: http.StatusOK, Header: make(http.Header),
					Body: io.NopCloser(strings.NewReader("asset")), Request: req}
				if req.URL.Host == "api.github.com" {
					require.Equal(t, "Bearer test-private-token", req.Header.Get("Authorization"))
					resp.StatusCode = http.StatusFound
					resp.Header.Set("Location", "https://release-assets.githubusercontent.com/signed-asset")
				} else {
					require.Empty(t, req.Header.Get("Authorization"))
				}
				return resp, nil
			})
			client.httpClient.Transport = transport
			client.downloadHTTPClient.Transport = transport
			assetURL := "https://api.github.com/repos/kibght/sub2aouter/releases/assets/123"
			if download {
				require.NoError(t, client.DownloadFile(context.Background(), assetURL, filepath.Join(t.TempDir(), "archive"), 100))
			} else {
				_, err := client.FetchChecksumFile(context.Background(), assetURL)
				require.NoError(t, err)
			}
			require.Equal(t, []string{"api.github.com", "release-assets.githubusercontent.com"}, hosts)
		})
	}
}

func TestGitHubReleaseClientAssetRedirectLimit(t *testing.T) {
	client, ok := NewGitHubReleaseClient("", false).(*githubReleaseClient)
	require.True(t, ok)
	var calls int
	client.downloadHTTPClient.Transport = githubReleaseRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: http.StatusFound,
			Header: http.Header{"Location": []string{req.URL.String()}},
			Body:   io.NopCloser(strings.NewReader("")), Request: req}, nil
	})
	err := client.DownloadFile(context.Background(), "https://api.github.com/repos/kibght/sub2aouter/releases/assets/123", filepath.Join(t.TempDir(), "archive"), 100)
	require.ErrorContains(t, err, "stopped after 10 redirects")
	require.Equal(t, 10, calls)
}
