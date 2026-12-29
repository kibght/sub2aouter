//go:build unit

package service

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestPrivateReleaseAssetURLValidation(t *testing.T) {
	base := "https://api.github.com/repos/" + githubRepo + "/releases/assets/"
	require.NoError(t, validateDownloadURL(base+"123"))
	for _, assetURL := range []string{
		base, base + "0", base + "-1", base + "abc", base + "123/extra",
		base + "123?download=1", base + "123?", base + "123#fragment", base + "%31",
		"https://api.github.com/repos/other/repo/releases/assets/123",
		"https://api.github.com/repos/" + githubRepo + "/contents/123",
		"http://api.github.com/repos/" + githubRepo + "/releases/assets/123",
		"https://api.github.com:443/repos/" + githubRepo + "/releases/assets/123",
		"https://user@api.github.com/repos/" + githubRepo + "/releases/assets/123",
		"https://api.github.com.evil.example/repos/" + githubRepo + "/releases/assets/123",
	} {
		t.Run(assetURL, func(t *testing.T) { require.Error(t, validateDownloadURL(assetURL)) })
	}
}

type privateAssetsClientStub struct {
	downloadableGitHubClientStub
	downloadURL string
	checksumURL string
	destName    string
}

func (s *privateAssetsClientStub) DownloadFile(ctx context.Context, assetURL, dest string, maxSize int64) error {
	s.downloadURL, s.destName = assetURL, filepath.Base(dest)
	return s.downloadableGitHubClientStub.DownloadFile(ctx, assetURL, dest, maxSize)
}

func (s *privateAssetsClientStub) FetchChecksumFile(ctx context.Context, assetURL string) ([]byte, error) {
	s.checksumURL = assetURL
	return s.downloadableGitHubClientStub.FetchChecksumFile(ctx, assetURL)
}

func TestUpdateServicePrivateAssetsUpdateAndRollback(t *testing.T) {
	for _, ext := range []string{".tar.gz", ".zip"} {
		for _, rollback := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/rollback_%t", ext, rollback), func(t *testing.T) {
				dir := t.TempDir()
				exePath := filepath.Join(dir, "sub2api")
				require.NoError(t, os.WriteFile(exePath, []byte("old-binary"), 0o755))
				archiveName := fmt.Sprintf("sub2api_0.2.29_%s_%s%s", runtime.GOOS, runtime.GOARCH, ext)
				payload := []byte("private-release-binary")
				archiveBytes := buildTarGzWithBinary(t, "sub2api", payload)
				if ext == ".zip" {
					archiveBytes = buildZipWithBinary(t, "sub2api.exe", payload)
				}
				assetBase := "https://api.github.com/repos/" + githubRepo + "/releases/assets/"
				release := &GitHubRelease{TagName: "v0.2.29", Assets: []GitHubAsset{
					{Name: archiveName, APIURL: assetBase + "123", BrowserDownloadURL: "https://github.com/" + githubRepo + "/releases/download/v0.2.29/" + archiveName},
					{Name: "checksums.txt", APIURL: assetBase + "124", BrowserDownloadURL: "https://github.com/" + githubRepo + "/releases/download/v0.2.29/checksums.txt"},
				}}
				client := &privateAssetsClientStub{downloadableGitHubClientStub: downloadableGitHubClientStub{
					archiveName: archiveName, archiveBytes: archiveBytes,
					updateServiceGitHubClientStub: updateServiceGitHubClientStub{release: release, recentReleases: []*GitHubRelease{release}},
				}}
				currentVersion := "0.2.28"
				if rollback {
					currentVersion = "0.2.30"
				}
				svc := NewUpdateService(&updateServiceCacheStub{}, client, currentVersion, "release")
				svc.executablePathFn = func() (string, error) { return exePath, nil }
				svc.verifyBinaryFn = func(_ context.Context, name string) error {
					got, err := os.ReadFile(name)
					require.NoError(t, err)
					require.Equal(t, payload, got)
					return nil
				}
				if rollback {
					require.NoError(t, svc.RollbackToVersion(context.Background(), "0.2.29"))
				} else {
					require.NoError(t, svc.PerformUpdate(context.Background()))
				}
				require.Equal(t, assetBase+"123", client.downloadURL)
				require.Equal(t, assetBase+"124", client.checksumURL)
				require.Equal(t, archiveName, client.destName)
				got, err := os.ReadFile(exePath)
				require.NoError(t, err)
				require.Equal(t, payload, got)
				backup, err := os.ReadFile(exePath + ".backup")
				require.NoError(t, err)
				require.Equal(t, []byte("old-binary"), backup)
			})
		}
	}
}
