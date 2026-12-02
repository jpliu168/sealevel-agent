---
name: sea-level-outlook
description: Near-future sea level at a place, e.g. "how much will sea level rise at Wilmington in the next 10 years?", "what will Boston look like by 2035?", "projected rise in Hong Kong by 2040". Extrapolates the gauge's own record and compares it with official scenarios.
---
# Near-future outlook (next 1-30 years)

1. Resolve the place to a gauge as in `sea-level-at-place` (`geocode`,
   `find_stations`, 50 mi). Prefer a gauge with a long record (30+ years);
   outside the US that usually means a PSMSL gauge.
2. Turn the question into `years_ahead`, counted from the last complete year
   of data (2025): "next 10 years" → 10, "by 2040" → 15. Over 30 years, say a
   statistical outlook is not appropriate and go to step 5 only.
3. Call `project_sea_level` (default `window_years` 30). It returns:
   - `recent_linear`: the recent rate carried forward, with a range for the
     trend line and a wider range for any single year;
   - `full_record_linear`: the century-scale rate (usually lower);
   - `with_acceleration`: a curve fit, for sensitivity only;
   - `noaa_2022_scenarios` for US gauges (rise from 2025 and the level relative
     to 2005, with the 17th-83rd percentile range);
   - `file`: an SVG plot of the record and the outlook. Give the user its path.
4. Answer in this order:
   - **Bottom line:** "If the last 30 years' rate continues, about X mm (Y in)
     more by YEAR (range A to B)." Convert mm to inches for US users.
   - **Context:** compare with the full-record rate and, in the US, with the NOAA
     Intermediate scenario (and Low to High). If the recent rate is well above
     the long-term one, say sea-level rise has sped up at this gauge, and
     whether `with_acceleration.significant` is true.
   - **Year-to-year noise:** a single year can be several centimeters above
     or below the trend (El Niño, Gulf Stream shifts, storms). Quote
     `single_year_range_mm`.
   - **What it is not:** a statistical extrapolation, not a physical projection;
     relative sea level, so land motion is included. For planning, point to the
     NOAA Sea Level Rise Viewer / 2022 report (US) or the NASA Sea Level
     Projection Tool (IPCC AR6) elsewhere.
5. Beyond about 30 years, or when asked about 2100: describe the official
   scenarios (NOAA 2022 values from the tool for US gauges; IPCC AR6
   qualitatively elsewhere) instead of extrapolating.
