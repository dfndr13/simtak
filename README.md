# SimTAK

> **Using CloudTAK?** Get [SimTAK for CloudTAK](https://github.com/dfndr13/cloudtak-plugin-simtak)
> instead. It is the main version and gets the new features. This standalone one
> runs without CloudTAK and gets fixes only.

A training simulator for TAK. A trainer runs drones, aircraft, fire engines,
ambulances, patrol cars and other units from a web page, and SimTAK turns
them into the same messages real devices send (Cursor on Target, "CoT").
Trainees see them in their normal app (ATAK, WinTAK, CloudTAK and others) and
never open SimTAK.

**Status:** in development. It has only been run in dry-run mode, where the
messages are built but nothing is sent to a TAK Server. See
[Going live](backend/README.md#going-live) for what is missing.

## What it does

- **Units:** 33 types in three groups (air, ground, emergency services),
  friendly, hostile, neutral or unknown. Click a type, then click the map.
- **Movement:** hold, orbit, search pattern, fly to a point, fly a heading, and
  drive on real roads.
- **Events:** fires, floods, restricted areas and incidents, lost link, lost contact, 911 alerts,
  chat.
- **Orders in everyday words:** "send engine 4 to 9th and Main, then bring
  it home".
- **Scenarios:** 36 ready-made ones you can place anywhere on the map, or record
  your own, save it, and replay it.
- **Screen recording:** save the map as a video for a class or review.

## Try it

You need Docker and Python 3. From the repo folder:

```bash
(cd backend && docker run --rm -v "$PWD":/app -w /app node:24-alpine npm ci)
bash backend/run-dev.sh                  # backend, dry-run, 127.0.0.1:8090
python3 backend/dev-proxy.py             # console, http://127.0.0.1:8092
```

Open http://127.0.0.1:8092. On a remote server, tunnel the port first:
`ssh -L 8092:127.0.0.1:8092 you@server`.

The footer of the side panel shows **relay: not configured**. Until you click
**set endpoint**, the console sends nothing to the backend, not even in dry-run;
enter `/sim-inject` to have it build the messages. It has to be set again each
time the page is opened.

## Training area

SimTAK works anywhere in the world and opens on a world map. In the **Training
Area** box, type a city, an address or coordinates and press **Go**, move the map
until it looks right, then press **Use this view**. SimTAK opens there from now on.

Under **Named places**, add the spots you use often, such as a training ground or a
staging area. Type where it is, or leave that blank to use the middle of the map.
Then use the name in any order: "send engine 4 to the training ground".

Places are looked for near the unit first, then further out, so "the hospital"
means the closest one. SimTAK asks before sending a typed order very far away.
Orders are in English, but place names can be in any language.

The area and the named places are saved in `backend/area.json`, which is not in
git.

## Units

Each unit has a card in the side panel with its mode, altitude, side and
buttons. Drag a unit on the map to move it. The **Live Telemetry** table lists
every live unit's speed, altitude and course. Altitude is feet above the ground.

| Mode | What it does | Who |
|---|---|---|
| Manual | Stays where you put it | all |
| Orbit | Flies a circle | aircraft |
| Pattern | Follows points you draw, over and over | all but fixed sites |
| Inbound | Flies to a point | aircraft |
| Heading | Flies a heading until told otherwise | aircraft |
| Drive | Follows roads to a point and stays there | ground |

Fire stations and command posts are fixed sites.

## Ground units on roads

Ground units have a **DRIVE** mode. Pick a destination on the unit's card, or
type an order such as "ENGINE 4 go to the airport". The unit follows
real roads at normal traffic speed, or at a speed you set in mph, and stays on
the map when it arrives. Tick **Cross-country**, or say "cross country" in the
order, for a straight line instead. If no route is found, the unit holds where it
is and its card says why.

Recordings keep the whole route, so replaying one needs no internet. A written
scenario can give only the destination (`"mode":"drive","params":{"driveTo":[lat,lon]}`).

Routes come from the public OpenStreetMap routing service by default, which
receives the start and end points and allows light use only. For regular classes,
set `SIM_ROUTE_DRIVING_URL` and `SIM_ROUTE_WALKING_URL` to your own
OSRM-compatible service.

## 911 alerts and chat

A live unit's card has a **911 ALERT** button; press it again to cancel. The
quick command bar also offers "Ring the bell" and "In contact". The alert follows
the unit as it moves. TAK Server repeats an alert until it is cancelled, so
stopping or removing a unit cancels its alert too. Closing the console page does
not, so cancel alerts first.

The chat box sends a message to All Chat Rooms from any live unit or from
DISPATCH. Orders can be typed as well: "ENGINE 4 mayday", "cancel ENGINE 4
alert", "ENGINE 4 says water on the fire", "dispatch says copy".

Every alert and message is marked EXERCISE. Both can be recorded, replayed and
used in scenarios. A unit that is out of contact can't send either.

## Fly a heading

Aircraft have a **HEADING** mode: they turn onto a heading and fly it until told
otherwise. Set it on the card (type it, or tap the map to point the aircraft that
way), from the quick command bar, or by typing an order:

- "HELO 1 fly heading 270 at 90 knots", "HELO 1 head north"
- "HELO 1 turn left 270": a three-digit number is the heading to turn to
- "HELO 1 turn right 30" or "turn right 30 degrees": the amount to turn by

Headings are degrees true. Aircraft turn at a realistic rate: 3 degrees a second,
slower for fast jets, quicker for small drones. The dashed line on the trainer's
map shows the next two minutes of flight.

## Fires, floods and incidents

Pick **Fire**, **Flood**, **Restricted area** or **Incident** under Events, then
click the map. A restricted area is a flight restriction or an evacuation zone. An
incident is a single spot, such as a wreck or a downed power line. Each one gets a
card in the side panel where you can:

- rename it ("Grass fire"),
- set its size in feet across and how many minutes it takes to get there, larger
  or smaller (0 minutes is at once),
- put it out or clear it.

Drag it on the map to move it. Or type it:

- "start a 5 acre grass fire near 9th and Main"
- "there's a wreck at Oak and 3rd, send engine 4"
- "grow the fire to 40 acres over 20 minutes", "make the flood bigger"
- "have engine 4 put out the fire": it goes out when the engine gets there
- "put out the fire", "clear all floods"

Trainees see a marker with the name, starting with EXERCISE, and for fires,
floods and restricted areas the outline of the area, updated as it grows. Units don't react to them by
themselves.

## Lost link and lost contact

A live drone's card has a **LOST LINK** button. The drone can fly home and land
(a fixed-wing circles home), hold and then fly home, or go silent. Other units
have **LOST CONTACT**, which is always silent. A silent unit keeps working in the
simulation and stays visible to the trainer, faded, but nothing is sent for it,
so it ages off trainees' maps. While a drone has lost link it can't be steered.
**RESTORE** puts the unit back to work.

It can also be typed ("DRONE 1 loses link", "lost contact with ENGINE 4",
"restore link to DRONE 1"), recorded and replayed.

## Giving orders in everyday words

Type an order into the box the way you would say it. SimTAK uses no AI:
the reader (`backend/orders.js`) is plain code, so it is free, it works the same way every time, and the only thing that leaves the server is
the name of a place that has to be looked up on OpenStreetMap.

- **Sending units:** "send engine 4 to 9th and Main", "get the drone over
  the fire", "send patrol 2 to help engine 7", "both engines go to the
  hospital", "send the closest ambulance to Main and Iron", "move the drone
  half a mile north", "everybody go home".
- **Several steps:** "drone 1 check out the fire, circle it for five minutes,
  then come home". Each step waits for the one before it. A circle with no
  time given is flown once around. The unit's card shows what is still to
  come, and a new movement order replaces it.
- **Flying:** "take the drone up to 600 feet", "go up 200", "turn left two
  seven zero", "have the drone search the park", "land at the airport".
- **New units:** "add two ambulances at the hospital", "put a drone over the
  fire and have it circle", "add an enemy drone called Bandit 1 over the airport".
  "Send **an** engine" adds one; "send **the** engine" means one on the map.
- **The rest:** "engine 4 mayday", "drone 1 loses link", "engine 4 says need
  more water", "mark patrol 2 as hostile", "rename drone 1 to Hawk 3", "get
  rid of engine 7".

"It" and "them" mean whoever the last order was for. Small spelling mistakes
in callsigns and named places are fine; a wrong number never is. A place can
be a named place, a street corner, an address, a latitude and longitude,
another unit, or something on the map such as a fire.

If an order could mean more than one unit, SimTAK asks and shows a button for
each. If it doesn't understand part of an order, it says which part and does
none of it. It can't follow "if" or "don't", and it can't keep a unit moving
behind another one: "follow" goes to where that unit is now.

The **quick-command bar** does the same jobs with menus instead of words.

Pieces: `POST /sim-command/parse` turns the words into steps, every step is
checked before it is sent back, and the console carries them out. To teach it
a new phrase, add a line to `backend/orders.test.js` and run
`node --test orders.test.js` in `backend/`.

## Scenarios

**Ready-made scenarios** work anywhere. Move the map to your area, pick one from the
list (windstorm, flood rescue or coastal storm), and click where the middle of it should
be. The starting picture appears. Click again to move it, or use the slider to turn it
so the water is on the right side, then press **Play**. Distances stay the same, and
ground units find the real roads. To keep it in that place, give it a name and press
Save. **Place on the map** does the same for any saved scenario.

Each one sets up a problem in the first few minutes, then keeps the aircraft flying for
at least five minutes in all while people work on it.

**REC** in the Scenario box records what you do: new units, movement, altitude,
callsign and side changes, fires and floods, lost link, alerts, chat and removals.
What is already on the map when you press REC is included, as it is at that moment:
an engine halfway along its route goes on from there. You can't record while a
replay is running. Give it a name
and save it, then pick it from the list to load and **Play** it. Play clears the
map first, and Pause freezes the units. Units placed in the first 15 seconds
appear at once, so the starting picture is complete; everything after that happens
at its recorded time, and the replay runs as long as the recording did. Paused or
finished, the units stay on trainees' maps until you press Stop.

A scenario is a JSON file, `{ "name": ..., "actions": [...] }`, in
`backend/scenarios/`. That folder is not in git, so back it up yourself. Each
action has a time `t` in milliseconds from the start.
They are all described in [SCENARIO-FORMAT.md](backend/SCENARIO-FORMAT.md). Besides
units, a scenario can hold:

| Action | What it shows |
|---|---|
| `fire`, `flood` | a hazard that grows over time |
| `zone` | a restricted area |
| `fault` | an incident, such as a downed power line |
| `hazard` | a change to one of these: size, place, name, or removed |
| `line` | a line between two points, such as a planned flight path |
| `message` | a line in the Comms log |

Fires, floods and incidents are removed when the scenario clears them or you press
Stop. Lines and Comms messages stay on the trainer's screen.

**Screen recording** is separate: the **Record** button at the top saves the
browser tab as a video and hides the trainer's controls while it runs.

## Outside services

| Used for | Service | What it receives |
|---|---|---|
| Place names and street corners | OpenStreetMap (Nominatim) | the place you typed and roughly where to look; the middle of the map when you save an area |
| Road routes | OpenStreetMap routing | start and end points |
| Ground height | Open-Meteo | unit positions, rounded to about 1 km |
| Map pictures | OpenStreetMap, OpenTopoMap, Esri | the area you look at |
| Page libraries | cdnjs, jsDelivr | nothing about the exercise |

Without internet, recorded scenarios still replay, but the map background and
the military symbols may be missing.

## Structure

```
web/index.html           the trainer console, no build step
web/engine.js            moves the units, spreads fires, records and plays scenarios  (tests: engine.test.js)
web/placement.js         moves a scenario to another place
backend/server.js        builds the messages, sends them, saves scenarios
backend/orders.js        reads typed orders        (tests: orders.test.js)
backend/places.js        finds places and street corners  (tests: world.test.js)
backend/area.js          the training area and named places
backend/ground.js        ground height and the height correction
backend/roads.js         finds road routes
backend/README.md        settings, endpoints, going live
backend/ready-made/      the scenarios that come with SimTAK
backend/SCENARIO-FORMAT.md  how a scenario file is written
THIRD-PARTY-NOTICES.md   licenses of code we adapted
```

SimTAK runs on its own. It shares no process with CloudTAK or Node-RED, but
builds its messages with [@tak-ps/node-cot](https://github.com/dfpc-coe/node-CoT),
the library CloudTAK uses.

Heights use the EGM96 model, the same one ATAK uses, from
[egm96-universal](https://github.com/nicolas-van/egm96-universal) (MIT).

## License

MIT. See [LICENSE](LICENSE), and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
for code adapted from other projects.
