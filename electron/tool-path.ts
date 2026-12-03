import { posix as path } from "node:path"

// Apps opened from Finder or the Dock get launchd's PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), so yt-dlp and ffmpeg installed with
// Homebrew, MacPorts or pipx are not found. These folders go last so a PATH
// inherited from a terminal keeps its order.
export function macToolPath(current: string | undefined, home: string): string {
  const folders = current ? current.split(path.delimiter) : []
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", path.join(home, ".local/bin")]
  return [...folders, ...extra.filter((folder) => !folders.includes(folder))].join(path.delimiter)
}
