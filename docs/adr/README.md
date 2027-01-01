# Architecture decision records

Each record explains one architectural decision: the context, what was decided, its consequences, and the alternatives that were rejected. Records are not edited after they are accepted. To change a decision, add a new record that supersedes the old one, and set the old one's status to `superseded by N`.

| # | Decision | Status |
|---|---|---|
| [1](0001-electron-with-bundled-chromium.md) | Electron with bundled Chromium | accepted |
| [2](0002-stream-only-torrents.md) | Torrents are stream-only, with no seeding | accepted |
| [3](0003-youtube-lives-via-ffmpeg.md) | YouTube livestreams play through yt-dlp and ffmpeg | accepted |
| [4](0004-main-process-in-typescript.md) | Main process in TypeScript, bundled to CommonJS | accepted |
| [5](0005-watched-folders-keep-missing-tracks.md) | Watched folders keep tracks whose files disappear | accepted |
| [6](0006-updates-from-github-releases.md) | In-app updates through electron-updater and GitHub releases | accepted |
| [7](0007-headless-server-and-pwa.md) | Headless Node.js server and PWA for mobile streaming | accepted |
| [8](0008-desktop-remote-access-and-transcoding.md) | Desktop remote access, on-demand transcoding, and remote YouTube playback | accepted |
| [9](0009-preference-patches.md) | Clients send preference patches instead of the whole document | accepted |
| [10](0010-headless-discover.md) | Discover and torrent saving on the headless server | accepted |

New records use the next number and the same sections: Context, Decision, Consequences, Alternatives considered.
