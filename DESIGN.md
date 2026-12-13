# NSH File Explorer — Design System & Motion Inventory

## Visual Direction

Inspired by Windows 11 **Files** (`files-community/Files`): a calm, native, high-clarity desktop file explorer built on Fluent-style neutral layered surfaces, crisp hairline borders, restrained accent color, and generous scanning lanes.

- **Target platform family**: Desktop (Windows, macOS, Linux) and Web (desktop idiom). Compact pointer-and-keyboard density (28–32pt controls, 14–16pt icons, 32pt file rows, 40pt custom title/tab bar).
- **Shell**: Custom `TitleBar` (`titleBar: { style: "hidden", height: 40 }`) carrying browser-style folder tabs + Command/Address bar + `ResizablePanelGroup` (Left Sidebar | Main File List/Grid | Collapsible Details Pane) + 28pt Status Bar.

## Semantic Theme Tokens (`nsh.json`)

All presentation colors resolve from semantic tokens in light and dark appearance:

- **Surfaces**: `background` (window chrome / toolbar), `card` (main file canvas & details pane), `sidebar` (left navigation rail), `popover` (menus, dialogs, tooltips), `muted` (hover/subtle fills), `accent` (selection & hover highlight).
- **Text**: `foreground` (primary labels & file names), `muted-foreground` (dates, sizes, types, paths, empty hints).
- **Interactive**: `primary` / `primary-foreground` (default commit actions, drive usage fill, active tab indicator), `destructive` (delete confirmation & error states), `border` / `input` / `ring` (1px hairlines and outward focus ring).
- **File semantic roles**: `folder` (warm amber folder glyph), `code` (cool indigo code glyph), `media` (emerald image/media glyph), `archive` (amber/orange archive glyph), and `git-clean` / `git-modified` / `git-added` / `git-untracked` / `git-conflict` / `git-ignored` / `git-badge-fg` (TortoiseGit-style bottom-left icon overlays).
- **Radii**: `radius` (6pt controls, menus, rows), `radius-lg` (8pt cards, dialogs, tabs).

## Motion Tokens (`src/ui/motion.ts`)

| Token | Duration | Usage |
| --- | --- | --- |
| `instant` | 120ms | Hover wash, border & color transitions |
| `fast` | 180ms | Button press scale (0.97 / 0.95), toggle state, tab close |
| `base` | 240ms | Menu/popover exit, selection & layout transitions |
| `slow` | 360ms | Dialog/menu entrance |

## Screen Motion Inventory

| State Change | Tool & Tokens | Reduced Motion |
| --- | --- | --- |
| Toolbar / command button hover | CSS transition (`transition-colors duration-120 ease-out`) to `bg-muted` | Instant |
| Toolbar / command button press | `transition-transform duration-150` + `active:scale-[0.97]` (icon button `0.95`) | `motion-reduce:active:scale-100` (no scale) |
| Sidebar item & file row hover / press | `transition-colors duration-120` wash to `bg-muted` / `active:bg-accent`; rows do not scale | Instant |
| Active tab switch & overflow scroll | Surface color transition on tab pill; smooth horizontal `scrollTo` into view when tabs overflow | Instant (`animated: !reduceMotion()`) |
| Dropdown Menu & ContextMenu open / close | `popupStartingClass="opacity-0 scale-95 -translate-y-1"` + `popupEndingClass="opacity-0 scale-95"` with `transition duration-150` | Instant (`motion-reduce:transition-none`) |
| Dialog (New Folder / New File / Rename) open / close | `Dialog` `animation="fade"` | Instant |
| Details / Preview pane show / hide | `LayoutAnimation` (`base`, 240ms) triggered on user toggle | Instant (skip `LayoutAnimation` when `reduceMotion()`) |
| Drive usage bar fill | Static / `transition-all duration-200` on refresh | Instant |
| File list scroll & row recycling | No per-row enter animation on recycled `List` cells (avoids flicker on large directories); Git status overlays appear cleanly without row enter motion | None |
| Status bar Git branch pill | `transition-colors duration-120` hover/active wash (`MOTION_CLASSES.hoverWash`) | Instant |
| Sidebar update pill & download spinner | `animate-spin` loop while downloading; `MOTION_CLASSES.buttonPress` (`active:scale-[0.97]`) on action pill | `motion-reduce:animate-none` / `motion-reduce:active:scale-100` |
| File Shelf dock show / hide & drop highlight | `LayoutAnimation` (`200ms`) on open/close; `transition-colors duration-120` drop-target highlight | Instant (skip `LayoutAnimation` when `reduceMotion()`) |
| Transfer pause / resume banner state | Semantic `warning` progress bar & icon swap with instant pause/resume button feedback | Instant |
| Tab drag-to-detach ghost | Floating `FileDragGhost` badge & icon swap (`external-link`) when dragged away from the tab bar | Instant |
| Release Notes ("What's New") modal | `Dialog` `animation="fade"` | Instant |
| DiskTree mode switcher (`Analyzer` / `Duplicates` / `Health`) & filter pills | Surface/border color transition (`MOTION_CLASSES.hoverWash`, `duration-120`); view swaps cleanly without per-row list enter flicker | Instant |
| DiskTree Duplicates & Space Health list rows & selection checkboxes | `MOTION_CLASSES.hoverWash` (`duration-120`) hover/selection wash; no per-row enter animation on virtualized `List` cells | Instant |
| DiskTree NTFS Hardlink merge confirmation modal | `Dialog` `animation="fade"` | Instant |
| Live / continuous indicator | None (directory listing is fast local I/O; brief text loading state if pending; deterministic `ProgressBar` during funnel dedupe / hardlink merge) | None |

## Keyboard & Accessibility Contract

- `Alt+Left` / `Alt+Right` / `Alt+Up`: Back / Forward / Up to parent directory
- `Ctrl+T` / `Ctrl+W`: New tab / Close active tab
- `Ctrl+L`: Focus address bar to edit path directly
- `Ctrl+F`: Focus search/filter input
- `Ctrl+Shift+N`: New folder dialog
- `F2`: Rename selected item
- `F5` / `Ctrl+R`: Refresh current directory
- `Ctrl+C` / `Ctrl+X` / `Ctrl+V`: Copy / Cut / Paste selected items
- `Delete` / `Shift+Delete`: Move selected items to Recycle Bin / Permanently delete (`AlertDialog`)
- `Space`: Toggle Quick Look preview overlay for selected item (`Left` / `Right` steps between items)
- `Alt+Shift+P`: Toggle Dual Pane mode
- `Alt+Shift+S`: Toggle File Shelf staging dock
- `Escape`: Dismiss active overlay, exit path editing, or clear search
- Every icon-only button has an `accessibilityLabel` and `Tooltip`; all controls use `nsh/base` primitives with `focus-visible:` rings.
