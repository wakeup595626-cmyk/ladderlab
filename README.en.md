# LadderLab

[中文](README.md) | English

[![CI](https://github.com/wakeup595626-cmyk/ladderlab/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wakeup595626-cmyk/ladderlab/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-2ea44f)](https://wakeup595626-cmyk.github.io/ladderlab/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.12%20%7C%20%5E24%20%7C%20%3E%3D26-339933?logo=nodedotjs&logoColor=white)](package.json)

LadderLab is a Chinese-first, browser-based PLC ladder-logic teaching simulator. Build,
run, and inspect relay logic without installing TIA Portal or connecting to physical PLC
hardware.

![LadderLab workspace](docs/screenshot.png)

> LadderLab is an independent educational project. It is not a Siemens product or an
> official replacement, and it cannot open `.ap21` / `.zap21` projects directly. There are
> two import routes: for **faithful diagrams that match the TIA Portal printout**, print the
> LAD block to PDF in TIA Portal and import that PDF, which LadderLab displays as-is; to
> **edit the logic in the browser**, export one LAD block as SimaticML XML plus its PLC
> tag-table XML, place both in a ZIP, and import it for LadderLab to redraw on its own
> canvas. Proprietary instructions, hardware configuration, and write-back to TIA Portal are
> out of scope. Its V14/V21 instruction profiles represent documented teaching subsets, not
> complete reproductions of those software versions.

## What it does

- Author ladder programs with contacts, parallel branches, coils, function boxes, variable
  tables, compile diagnostics, and scan-cycle simulation.
- Use timers, counters, edge detection, and a focused integer instruction set.
- Start from 14 built-in teaching examples across course experiments, machine-design
  exercises, and introductory demonstrations.
- Save local projects as `.ladderlab.json`, export PNG/SVG diagrams, produce paginated PDF
  program sheets, and generate shareable project links.
- Import a TIA printout: a PDF printed from TIA Portal and displayed as-is, or single
  PNG/JPG/WebP images or an image ZIP. Browse by block and page, export PDF pages as
  2×/3×/4× PNG (images export at their original size), or zip every page. Printouts are
  read-only.
- Import a TIA Portal V21 Openness export containing one LAD block XML and its PLC tag-table
  XML in a ZIP, restoring contacts, coils, serial/parallel branches, and networks as an
  editable ladder program.
- Derive a reference sequential-function view from recognisable step, state, or cycle
  patterns in the current ladder program.
- Install the web app for offline use after the first successful load.

The complete Chinese guide, shortcut reference, simulation semantics, and browser
acceptance workflow live in [docs/GUIDE.md](docs/GUIDE.md).

For TIA export preparation, supported ladder elements, ZIP safety limits, and the CLI, see
[docs/TIA_OPENNESS_IMPORT.md](docs/TIA_OPENNESS_IMPORT.md).

For printouts that match what TIA Portal prints, see
[docs/TIA_PRINT_PDF.md](docs/TIA_PRINT_PDF.md): select the LAD block in TIA Portal, print to
`Microsoft Print to PDF`, then drop the PDF into **Import**.

## Run locally

Node.js `^22.12`, `^24`, or `>=26` is required; odd-numbered releases such as 23 and 25 are
outside the supported range.

```bash
npm ci
npm run dev
```

Build and verification:

```bash
npm run build
npm run check
npm run test:e2e
```

`npm run check` runs unit tests, type checking, linting, and the production build. The E2E
suite uses Playwright.

## Importing from TIA Portal

LadderLab cannot open `.ap21` / `.zap21` project files, and it does not produce files that
can be written back to TIA Portal. Choose the route that fits:

**Printout for output.** Print the LAD block in TIA Portal to PDF (`Microsoft Print to PDF`),
then choose **Import** and select the PDF. LadderLab shows the printed pages as-is; PNG
export re-rasterises the same page at 2×/3×/4×. A printout is a document layout, so it may
include headers and footers, and one network can span pages. It is read-only and cannot be
edited in the browser. See [docs/TIA_PRINT_PDF.md](docs/TIA_PRINT_PDF.md).

**Openness XML for editing.** Export one LAD block as SimaticML XML and its PLC tag table as
XML, place both in one ZIP, then choose **Import** in LadderLab. Strict import stops if any
network cannot be represented; partial import requires an explicit confirmation and never
restores skipped networks later.

Contacts, normal/set/reset coils, serial and nested parallel branches, and one coil per
network are supported. Timers, comparisons, MOVE, block calls, edge detection, multi-output
networks, SCL/FBD/HMI, `.ap21`/`.zap21`, and write-back to TIA Portal are not. Logical
topology, variables, and addresses are preserved where supported, but this redrawn route is
not a pixel-perfect TIA screenshot. See
[docs/TIA_OPENNESS_IMPORT.md](docs/TIA_OPENNESS_IMPORT.md) for details.

Image files can also be imported directly: one `.png` / `.jpg` / `.jpeg` / `.webp`, or a ZIP
of such images. Images have no text layer, so block names cannot be detected; they are shown
under a generic printout name and still export page by page.

## AI-assisted course design

The in-app **AI course design** panel is a prompt generator, not an automatic circuit
solver. It assembles the repository link, I/O requirements, state-table requirements, JSON
format, validation commands, and delivery boundaries into a prompt for a local coding
agent. The page does not call an AI service or upload the assignment text.

An agent can validate a generated project with:

```bash
node scripts/check-project.mjs path/to/project.ladderlab.json
node scripts/share-link.mjs path/to/project.ladderlab.json
```

Generated logic still needs simulation-based review. This workflow does not create SCL,
FBD, HMI, TIA Portal projects, or downloadable code for a physical PLC.

## Data boundaries

LadderLab always runs in guest mode, with no sign-in, registration, account, or cloud sync.
Projects, share links, favourites, and interface preferences remain in the current browser
and are never uploaded. Browser-site data removal also removes local projects, so important
work should be exported as `.ladderlab.json` or a complete project-library backup before
clearing site data or moving to another computer.

## Safety and scope

LadderLab is for teaching, editing, and simulation. The derived SFC view is a reference
visualisation, not an authoritative translation. Interlocks, timing, and scan-order details
remain governed by the ladder program. The project does not communicate with real PLCs and
must not replace hardware commissioning, safety review, or instructor approval.

## Contributing and licence

See [CONTRIBUTING.md](CONTRIBUTING.md). Simulation changes should include tests; UI and
instruction-profile changes should explain their teaching purpose and limits. LadderLab is
released under the [MIT License](LICENSE). Siemens, SIMATIC, TIA Portal, and related marks
belong to their respective owners; this project is not affiliated with or endorsed by them.
