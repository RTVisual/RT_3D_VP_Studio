#!/usr/bin/env bash
# RT 3D VP Studio — build the public release branch.
#
#   bash tools/make_release.sh [ref]          (ref defaults to main)
#
# Takes the tree of <ref>, drops the regression baselines (tests/**/*.json, *.png, *.npz: ~50 MB the users never
# need; they stay in the private history), and writes it as ONE commit with no parent on the branch `release`, tagged
# v<version> (version from pyproject.toml). The working tree, the index and <ref> are not touched.
#
# Publish (force-replaces the GitHub placeholder; pushes only this branch and tag, never the private history):
#   git push -f git@ssh.github.com:443/RTVisual/RT_3D_VP_Studio.git release:main v<version>
#   (ssh.github.com:443 because port 22 is blocked here; the remote URL form is ssh://git@ssh.github.com:443/...)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
REF="${1:-main}"
VERSION="$(git show "$REF:pyproject.toml" | sed -n 's/^version = "\(.*\)"/\1/p')"
[ -n "$VERSION" ] || { echo "no version in $REF:pyproject.toml" >&2; exit 1; }
TAG="v$VERSION"

IDX="$(mktemp)"; trap 'rm -f "$IDX"' EXIT
export GIT_INDEX_FILE="$IDX"
git read-tree "$REF"
DROPPED="$(git ls-files -- 'tests/**/*.json' 'tests/**/*.png' 'tests/**/*.npz' | wc -l)"
git ls-files -z -- 'tests/**/*.json' 'tests/**/*.png' 'tests/**/*.npz' | xargs -0 -r git rm -q --cached --
# not published until a lawyer has reviewed them (they stay in the private repo)
git rm -q --cached --ignore-unmatch -- SMALL_CREATOR_LICENSE.md CLA.md
TREE="$(git write-tree)"
unset GIT_INDEX_FILE

COMMIT="$(git commit-tree "$TREE" -m "RT 3D VP Studio $VERSION" -m "首个公开版本。许可：AGPL-3.0-only + 商业授权（见 NOTICE、COMMERCIAL.md）。
回归测试的基准数据（tests/ 下的 json / png / npz）没有随源码发布。" \
  -m "Co-Authored-By: Claude <noreply@anthropic.com>
Co-Authored-By: Gemini <noreply@google.com>")"
git branch -f release "$COMMIT"
git tag -f -a "$TAG" -m "RT 3D VP Studio $VERSION" "$COMMIT" >/dev/null

echo "release branch: $(git log --oneline -1 release)  (no parent; $TAG)"
echo "from $REF $(git rev-parse --short "$REF"); dropped $DROPPED test-data files; $(git ls-tree -r --name-only release | wc -l) files"
echo "publish: git push -f ssh://git@ssh.github.com:443/RTVisual/RT_3D_VP_Studio.git release:main $TAG"
