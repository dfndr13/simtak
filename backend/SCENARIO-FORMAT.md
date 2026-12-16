# Scenario file format

A scenario is a JSON file in `backend/scenarios/`:

```json
{"name": "Example", "actions": [{"t": 0, "action": "spawn", "uid": "ENG-1", "type": "fire_engine", "lat": 10.0, "lon": 20.0}]}
```

The easiest way to make one is to press **REC** and do it on the map. This page is
for writing or editing one by hand. Actions are replayed in order of `t`. For each
unit: spawn, then mode, then start, then any changes, then stop or remove.

## Timeline

- Every action has "t": integer milliseconds from scenario start (>= 0).
- Space events realistically: e.g. spawn at 0, start ~2000, later course/altitude changes tens of seconds apart.

## Coordinates

- WGS84 decimal degrees. South latitudes and west longitudes are negative.
- Every coordinate PAIR is [latitude, longitude], in that order: orbitCenter, each patternPoints entry, inboundStart, inboundEnd.
- Scalar "lat" / "lon" fields (on spawn, reposition and fault) are plain numbers, also degrees.

## Unit type keys (use exactly these)

```text
AIR (manual, orbit, pattern, inbound, heading):
  fixed_wing, helicopter, uas_fixed, uas_rotary, fighter, attack_air, bomber,
  cargo_air, tanker, isr_air, patrol_air, attack_helo, utility_helo, medevac_helo
GROUND (on the deck; only "manual", "drive" and "pattern" modes; altitude is 0/ignored):
  infantry, armor, recon_gnd, artillery, air_defense, engineer, ground_combat,
  ground_vehicle, armored_vehicle, utility_vehicle
EMERGENCY SERVICES (ground; "manual", "drive" and "pattern"; fire_station / eoc are fixed, "manual" only):
  fire_engine, fire_truck, water_tender, brush_truck, ambulance, le_ground,
  sar_ground, fire_station, eoc
```

## Affiliation (independent of type)

- Optional "affiliation" on a spawn action: "friend" | "hostile" | "neutral" | "unknown". Defaults to "friend".

## Actions

```text
1. spawn — MUST come before any other action that uses this unit's uid.
   {"t":0,"action":"spawn","uid":"HELO-1","type":"helicopter","affiliation":"friend","lat":39.09,"lon":-96.81,"callsign":"DUSTOFF6","alt":500}
   "uid": a unique string handle reused by every later action for this unit (convention: HELO-1, UASR-1, INF-1, FW-1).
   "affiliation", "callsign" and "alt" (feet) are optional; defaults apply if omitted. For GROUND types use alt 0 or omit it.
2. mode — set the movement mode.
   {"t":2000,"action":"mode","uid":"HELO-1","mode":"orbit","params":{ ... }}
   "mode" is one of: "manual" | "orbit" | "pattern" | "inbound" | "drive" | "heading".
   A unit only moves if it has BOTH a "mode" action AND a "start" action — put "mode" before "start".
   "params" by mode:
     manual  : {"lat":<n>,"lon":<n>}                              (optional reposition)
     orbit   : {"lat":<n>,"lon":<n>,                              (a point ON the ring = start pos)
                "orbitCenter":[lat,lon], "orbitRadius":<meters,>0>,
                "orbitAngle":<degrees, 0 = due north of center>}
     pattern : {"lat":<n>,"lon":<n>,                              (start pos, usually the first waypoint)
                "patternPoints":[[lat,lon],[lat,lon], ...],       (>= 2 points; the unit loops them)
                "patternIdx":0, "patternSpeed":<meters/second>}
     inbound : {"lat":<n>,"lon":<n>,                              (= inboundStart)
                "inboundStart":[lat,lon], "inboundEnd":[lat,lon], (end = landing point)
                "inboundT":0, "inboundSpeed":<meters/second>,
                "dispSpeed":<meters/second, optional>}            (move across the map at THIS rate
                                                                    instead, for pacing/runtime — the
                                                                    unit's reported telemetry/CoT speed
                                                                    still shows inboundSpeed, never
                                                                    dispSpeed; course/heading stays real)
     drive   : {"driveTo":[lat,lon]}                              (GROUND units only: follows real roads to
                                                                    the destination and stays there. This
                                                                    is how a ground unit responds or goes
                                                                    anywhere. Optional "driveSpeed":<m/s>,
                                                                    omit for normal traffic speed; optional
                                                                    "driveOffroad":true = straight line
                                                                    cross-country. Never include lat/lon.)
     heading : {"headingTo":<0-360 degrees true>}                 (AIR units only: turns onto that heading
                                                                    and flies it until another mode.
                                                                    Optional "headingTurn":"left"|"right"
                                                                    (omit = shortest way) and
                                                                    "headingSpeed":<m/s>. To turn by an
                                                                    amount instead, "headingBy":<degrees>
                                                                    with "headingTurn". Never lat/lon.)
3. start  {"t":3000,"action":"start","uid":"HELO-1"}   — unit goes live and starts moving.
4. stop   {"t":60000,"action":"stop","uid":"HELO-1"}   — freezes and ages the track out.
5. remove {"t":61000,"action":"remove","uid":"HELO-1"} — deletes the unit.
6. reposition  {"t":...,"action":"reposition","uid":"HELO-1","lat":<n>,"lon":<n>}
7. callsign    {"t":...,"action":"callsign","uid":"HELO-1","callsign":"..."}
8. altitude    {"t":...,"action":"altitude","uid":"HELO-1","alt":<feet>}
9. affiliation {"t":...,"action":"affiliation","uid":"HELO-1","affiliation":"friend|hostile|neutral|unknown"}  (flip a unit's side mid-scenario)
10. fault — an incident marker, such as a downed line. Trainees see it too. Not a unit: no uid, no "start", never moves. Use for downed power lines, substation arcing, equipment failures the trainees should see.
   {"t":45000,"action":"fault","id":"arc-1","lat":38.783,"lon":-97.6095,"durationMs":60000,"label":"Power arcing — downed line"}
   "id" (optional stable handle), "durationMs" (optional; > 0 = auto-clears after that long; omit = stays until the scenario is stopped/replayed), "label" (optional short caption). It simply appears at "t".
   "kind" (optional: "life-safety" for a 911/rescue call — renders a brighter, more urgent red than the default "infrastructure" look used for equipment/utility faults).
11. message — a trainer's-screen-only radio-traffic / alert line in the SimTAK console's Comms panel. NOT a unit, no map position, no CoT. Use for scripted comms ("Engine 4 reporting vegetation fire...") and alerts ("Possible energized line").
   {"t":190000,"action":"message","from":"UTIL CREW","text":"Requesting clearance to enter work area","kind":"radio"}
   "text" (required). "from" (optional sender label). "kind" (optional: "radio" default, or "alert" for the red style). Each line is stamped with the scenario time it fired and stays in the Comms panel for the rest of the run; the panel clears on stop/replay.
12. fire — a growing fire, drawn as a circle. Trainees see it too. Not a unit, never moves. The ring expands from "startRadius" to "endRadius" over "growMs" then holds.
   {"t":260000,"action":"fire","id":"brush-1","lat":38.841,"lon":-97.599,"startRadius":25,"endRadius":400,"growMs":90000,"label":"Vegetation fire"}
   "lat"/"lon" (required). "startRadius"/"endRadius" (optional metres, default 25 / 300). "growMs" (optional, default 45000). "durationMs" (optional; > 0 = auto-clears; omit = persists). "id"/"label" (optional).
13. flood — same growing-hazard mechanics as "fire", but drawn as a BLUE irregular polygon (organic, non-conforming outline) instead of an orange circle. Use for rising water / flood extent. The blob only scales as it grows; its shape is seeded from lat/lon/id so it is stable across frames.
   {"t":8000,"action":"flood","id":"flood-extent","lat":29.7550,"lon":-95.3620,"startRadius":1500,"endRadius":3500,"growMs":4000,"label":"Rising water — flood extent"}
   "lat"/"lon" (required). "startRadius"/"endRadius" (optional metres, default 300 / 1200). "growMs" (optional, default 45000). "durationMs" (optional). "color" (optional CSS colour, default blue). "id"/"label" (optional).
    zone — a restricted area (a flight restriction, an evacuation zone): same fields as fire, drawn as a dashed purple circle. Trainees see it too. Re-using an "id" replaces it.
   {"t":5000,"action":"zone","id":"restricted-area","lat":10.0,"lon":20.0,"startRadius":6500,"endRadius":6500,"growMs":1,"label":"RESTRICTED AREA"}
14. line — a trainer's-screen-only straight line drawn between two points on the SimTAK map. NOT a unit, no CoT, never moves. Use for a projected/planned flight path (e.g. a unit's next assignment before it turns to fly it), or a conflict/deconfliction indicator between two routes.
   {"t":8000,"action":"line","id":"air1-path","from":[29.69,-95.14],"to":[29.70,-95.05],"color":"#ffd21a","dashed":true,"label":"CONFLICT — Air 1 / Fire UAS 1"}
   "from"/"to" (required, [lat,lon] each). "color" (optional CSS colour, default a neutral white/cyan for a plain projected path — use yellow, e.g. "#ffd21a", for a conflict line). "dashed" (optional boolean, default false). "durationMs" (optional; > 0 = auto-clears; omit = persists). "id" (optional — re-using an id restyles/repositions the same line in place, e.g. turning a projected-path line into a conflict line). "label" (optional short caption).
15. link — a unit loses or regains its radio/data link.
   {"t":60000,"action":"link","uid":"UASR-1","state":"lost","behavior":"home"}   then later   {"t":240000,"action":"link","uid":"UASR-1","state":"restored"}
   "behavior" for uas_fixed / uas_rotary: "home" (flies back to where it started and lands), "hold" (waits "holdS" seconds, then flies home) or "silent" (stops reporting and ages off trainees' maps). Optional "returnAlt":<feet>. Every other unit type can only go "silent" (lost contact with a crew or aircraft).
16. alert — a unit presses its emergency button. Trainees get a real TAK alert marked EXERCISE. The unit must be started.
   {"t":90000,"action":"alert","uid":"ENG-1","state":"on","kind":"911"}   then later   {"t":240000,"action":"alert","uid":"ENG-1","state":"cancel"}
   "kind": "911" (default), "bell" (ring the bell) or "contact" (in contact).
17. chat — a chat message sent to everyone in the exercise, marked EXERCISE. From a started unit by "uid", or from anyone else by name.
   {"t":95000,"action":"chat","uid":"ENG-1","text":"Firefighter down, north side"}   or   {"t":97000,"action":"chat","from":"DISPATCH","text":"Copy, EMS en route"}
   Use chat for anything trainees should read on their own devices; use message (11) for lines only the trainer's console shows.
```

## Units of measure

- Altitude ("alt"): FEET.
- "orbitRadius": METERS (typical 800–5000).
- "patternSpeed" / "inboundSpeed": METERS PER SECOND (knots x 0.514444). Rough: helo/UAS 25–70 m/s, fixed-wing 90–250 m/s.
- "orbitAngle": DEGREES.

## Scenarios with no fixed place

The files in `backend/ready-made/` can be put anywhere. They are written around a made-up
middle point and carry these extra fields next to "actions":

- "title", "group" and "about": what the trainer sees in the ready-made list.
- "origin": [lat, lon] of the middle. That point goes where the trainer clicks.

The page keeps every distance and can turn the whole layout, so don't write compass
directions ("the north side") or real place names in the text. Use `drive` for ground units,
so they find the roads wherever the scenario ends up. New files show up after a restart.
