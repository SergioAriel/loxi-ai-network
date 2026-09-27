#!/usr/bin/env bash
set -euo pipefail

loxi_root="$(cd "$(dirname "$0")/.." && pwd)"
extension_dir="$loxi_root/sdk/ai-extension"
output_dir="$loxi_root/sdk/ai-ui/public"
archive="$output_dir/loxi-ai-worker.zip"
temporary_dir="$(mktemp -d)"
package_dir="$temporary_dir/loxi-ai-worker"

cleanup() {
  rm -rf "$temporary_dir"
}
trap cleanup EXIT

mkdir -p "$package_dir" "$output_dir"
rm -f "$archive"
for file in manifest.json background.js config.js offscreen.html popup.html popup.js presence.js; do
  cp "$extension_dir/$file" "$package_dir/$file"
done
mkdir -p "$package_dir/dist"
cp "$extension_dir/dist/offscreen.bundle.js" "$package_dir/dist/offscreen.bundle.js"

(cd "$temporary_dir" && zip -q -r "$archive" loxi-ai-worker)
echo "Extension package created at $archive"
