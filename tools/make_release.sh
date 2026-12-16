#!/usr/bin/env bash
# RT 3D VP Studio — build the public release branch.
#
#   bash tools/make_release.sh [ref]          (ref defaults to main)
#
# Takes the tree of <ref>, drops the regression baselines (tests/**/*.json, *.png, *.npz: ~50 MB the users never
# need; they stay in the private history), and adds it as one commit on top of the branch `release` (the public
# history: the repository is public since 2026-12-16, so it only grows, never force-pushed). The commit message lists
# the <ref> commits since the last release. A new version (pyproject.toml) gets the tag v<version>; a published tag is
# never moved. The working tree, the index and <ref> are not touched.
#
# Publish (only this branch and the new tag, never the private history; ssh.github.com:443 because port 22 is blocked):
#   git push ssh://git@ssh.github.com:443/RTVisual/RT_3D_VP_Studio.git release:main [v<version>]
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

git rev-parse -q --verify release >/dev/null || { echo "no release branch: fetch the public main into it first" >&2; exit 1; }
[ "$TREE" != "$(git rev-parse release^{tree})" ] || { echo "nothing to publish: release already has this tree"; exit 0; }
SRC="$(git rev-parse "$REF")"
PREV="$(git log -1 --format=%B release | sed -n 's/^Source-Commit: //p')"
if [ -n "$PREV" ] && git merge-base --is-ancestor "$PREV" "$SRC"; then
  CHANGES="$(git log --reverse --format='- %s' "$PREV..$SRC")"
else
  CHANGES="- $(git log -1 --format=%s "$SRC")"
fi
COMMIT="$(git commit-tree "$TREE" -p release -m "RT 3D VP Studio $VERSION" -m "$CHANGES" \
  -m "Source-Commit: $SRC
Co-Authored-By: Claude <noreply@anthropic.com>")"
git branch -f release "$COMMIT"
PUSH_TAG=""
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "tag $TAG already exists and stays where it is (bump the version in pyproject.toml for a new tag)"
else
  git tag -a "$TAG" -m "RT 3D VP Studio $VERSION" "$COMMIT" >/dev/null
  PUSH_TAG=" $TAG"
fi

echo "release branch: $(git log --oneline -1 release)"
echo "from $REF $(git rev-parse --short "$REF"); dropped $DROPPED test-data files; $(git ls-tree -r --name-only release | wc -l) files"
echo "publish: git push ssh://git@ssh.github.com:443/RTVisual/RT_3D_VP_Studio.git release:main$PUSH_TAG"
