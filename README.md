# sealevel-agent

**An AI agent that answers sea-level questions with real tide-gauge data, in the
US and worldwide, built three ways to teach how agents work.** Developed for NC State's Department
of Marine, Earth, and Atmospheric Sciences (MEAS).

Ask *"How has sea level changed at Wilmington, NC over the past 10 years?"* and
the agent finds the place, picks the nearest tide gauge within 50 miles,
downloads the monthly data, fits a trend with a 95% confidence interval,
compares it with the gauge's long-term record, plots it, and explains it. It works
the same for *"Hong Kong vs Sydney since 1990"* or *"the storm surge in Manila
during Typhoon Gaemi"*.

| Data provider | Gauges | Data | Station id |
|---|---|---|---|
| [NOAA CO-OPS](https://tidesandcurrents.noaa.gov) | ~300, US | monthly + hourly with tide predictions, to last month | `8658120` |
| [PSMSL](https://psmsl.org) | ~1,500, worldwide | quality-controlled monthly means, some from the 1800s, through 2025 | `psmsl:396` |
| [UHSLC](https://uhslc.soest.hawaii.edu) fast delivery | ~300–500, worldwide | daily + hourly, to 1–2 months ago | `uhslc:57` |

| | [`claude-code/`](claude-code) | [`codex/`](codex) | [`ollama/`](ollama) |
|---|---|---|---|
| **LLM** | Claude (cloud) | OpenAI model (cloud) | `qwen3.5:9b` or another model on your computer |
| **Harness** | Claude Code | OpenAI Codex CLI | our own ~200-line loop (`app/agent.mjs`) |
| **Skills** | 7 in `.claude/skills/` | the same 7, in `.agents/skills/` | 5, written for a small model |
| **Needs** | Claude Code + Claude plan | Codex CLI + ChatGPT plan or OpenAI key | Ollama |
| **Best for** | the most capable agent | teams on OpenAI | private, free, offline-friendly teaching |
| **Run** | `sealevel claude web` | `sealevel codex web` | `sealevel ollama web` |

All three use the **same MCP server**, [`shared/mcp/noaa-tides-server.mjs`](shared/mcp/noaa-tides-server.mjs),
which is the point: one data plug, three different agents. Claude Code and Codex
even share the same `SKILL.md` files, since skills are an open format.

## Quick start

```
git clone https://github.com/jpliu168/sealevel-agent.git
cd sealevel-agent
npm install -g .        # once: adds the `sealevel` command (no dependencies are downloaded)
sealevel                # menu: Claude Code or local model, then web page or terminal
```

```
sealevel
Which AI should answer?
  1) Claude Code (cloud, most capable)               ✔ installed 2.1.x
  2) OpenAI Codex (cloud, ChatGPT or OpenAI account) ✔ installed 0.17x
  3) Local model via Ollama (private, free, slower)  ✔ running, 9 models
How do you want to use it?
  1) Web page (plots and data in the browser)
  2) Terminal chat
  3) Check the setup
```

Skip the menu with `sealevel claude web`, `sealevel codex chat`, `sealevel ollama chat --model granite4.1:8b`,
`sealevel claude doctor`, or `sealevel ollama ask "How has sea level changed at Duck, NC?"`.
Without installing, use `node bin/sealevel.mjs` (or double-click `sealevel.command` on a Mac).
Each version's folder has its own README with details, demo questions, and options.

## How the pieces fit

```
 you ──▶ HARNESS (Claude Code, Codex CLI, or ollama/app/agent.mjs)
            │   loads AGENTS.md + skill descriptions
            ▼
          LLM ──── tool call ───▶ MCP server: noaa-tides ──▶ NOAA, PSMSL, UHSLC
            ▲                       (shared/mcp)               (cached 10 days)
            └────── result ─────────┘
            │
            ▼
       answer + plots + data files (in the version's outputs/ and data/)
```

| Concept | What it is here |
|---|---|
| **LLM** | the model that reads the question, plans, and writes the answer |
| **Harness** | the program that runs the loop: sends messages, runs requested tools, returns results, enforces permissions |
| **Agent instructions** | `AGENTS.md`: role, ground rules (50-mile radius, numbers only from tools, report uncertainty) |
| **Skills** | `SKILL.md` recipes the model loads only when a question matches |
| **MCP** | the Model Context Protocol: a standard way to plug tools and data into any agent |

## MCP tools (`noaa-tides`)

The server keeps its original name, but every tool works for all three providers:
`geocode` (any place in the world) · `find_stations` (within N miles, with
distance, provider, and record years; flags the same gauge listed by two providers) ·
`list_stations` (by US state or by country) · `get_monthly_mean` (CSV) ·
`compute_trend` (deseasonalized OLS, 95% CI corrected for autocorrelation) ·
`get_long_term_trend` (NOAA's published rate, or a fit to the full PSMSL/UHSLC
record) · `get_water_levels` (hourly level, tide, surge; for UHSLC gauges the
tide is fitted by the server, so the surge is approximate) · `plot_sea_level` (SVG,
providers can be mixed) · `project_sea_level` (near-future outlook, see below).

### Near-future outlook (`project_sea_level`, skill `sea-level-outlook`)

Ask *"How much will sea level rise at Wilmington in the next 10 years?"* and the
agent gives three statistical answers plus the official one:

| | What it does | Wilmington, NC, 2025→2035 (real data) |
|---|---|---|
| Recent rate continues | linear fit to the last 30 years of annual means, with a range for the trend and a wider range for any single year | 6.7 ± 3.1 mm/yr → **+68 mm** (36–99; a single year −21 to +156) |
| Long-term rate continues | linear fit to the whole record | 2.8 mm/yr → +28 mm |
| With acceleration | quadratic fit to the last 60 years (sensitivity test only) | +0.15 mm/yr² → +90 mm |
| **NOAA 2022 scenarios** (US gauges) | official projections from the Interagency Technical Report, via the NOAA API | Low +60 · Intermediate +75 · High +100 mm |

It also writes a plot of the record and the outlook. Outside the US there is no
official station API, so the agent points to the NASA Sea Level Projection Tool
(IPCC AR6). The agent is told to call this an extrapolation, not a prediction,
and to use the official scenarios for anything beyond 30 years.

Without internet, the server falls back to built-in data in
`shared/data/builtin`: all 303 NOAA water-level gauge locations, NOAA long-term
trends for 144 gauges, monthly means for 27 NOAA gauges (2016–2025), and a PSMSL
snapshot of ~1,400 gauges outside the US (locations, monthly anomalies 2006–2025
for ~690 of them, long-term trends).

### Clarifying questions

If a question is ambiguous ("sea level at Wilmington": North Carolina, Delaware, or
Massachusetts?), names a place with no gauge nearby, or is too vague to act on, the
agent asks one short question instead of guessing. `geocode` flags ambiguous
place names (only alternatives that are towns with a tide gauge within 50 miles
count), and `AGENTS.md` tells the agent when to ask and when to use a default and
say so. The question comes back in a `<clarify>` block: the web pages show the
options as buttons, and the terminal chat numbers them, so typing `1` answers.
The conversation keeps its context, so the agent then finishes the original request.

## Also in this repo

- [`browser-demos/`](browser-demos): single-file web versions (a faculty demo
  with a scripted vs. Claude brain, and a chat page using your own Claude or
  OpenAI API key).
- [`docs/`](docs): a slide deck explaining LLMs, harnesses, agents, skills, and
  MCP with all three versions.

## Data and credits

- US tide-gauge data: [NOAA CO-OPS Tides & Currents](https://tidesandcurrents.noaa.gov)
  (US government work, public domain). Please follow NOAA's API usage guidance.
- Worldwide monthly data: Permanent Service for Mean Sea Level (PSMSL), "Tide Gauge
  Data", retrieved from [psmsl.org](https://psmsl.org/data/obtaining/); Holgate et al.
  (2013), *J. Coastal Res.* 29(3), 493–504. Please cite PSMSL when you publish results.
- Worldwide daily and hourly data: University of Hawaii Sea Level Center fast-delivery
  data ([uhslc.soest.hawaii.edu](https://uhslc.soest.hawaii.edu)); Caldwell, Merrifield
  and Thompson (2015), NOAA NCEI, doi:10.7289/V5V40S7W. Fast-delivery data have had
  less quality control than the research-quality release.
- Place names: [OpenStreetMap Nominatim](https://nominatim.openstreetmap.org)
  (© OpenStreetMap contributors, ODbL); keep requests light, per its usage policy.
- AI answers can be wrong. Check important numbers on the NOAA, PSMSL, or UHSLC station pages.

## License

[MIT](LICENSE) © 2026 Paul Liu, NC State University MEAS.
