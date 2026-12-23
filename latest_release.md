## Rotary CAM 0.20.0 (beta)

Simultaneous 4th-axis CAM inside ncSender: open an STL or STEP part or draw a shape, rough and finish it around the A axis, clean up what the rotary passes can't reach with indexed passes, simulate it against the stock, and load the G-code straight into ncSender. Install it from ncSender › Settings › Plugins, or with the ZIP below (Install Plugin); updates show there as *Update available*. New to it? Read the [manual](https://github.com/stmoha/ncsender-plugin-rotary-cam/blob/main/MANUAL.md) before the first carve, and air-cut the first program on a new setup.

**New in 0.20.0**
- **Threads: cut a wooden screw.** A new strategy that cuts a screw thread on a plain round rod, for vise screws, clamps, threaded dowels and legs.
- **65 sizes to pick from**, inch and metric: wooden vise screws, the sizes metal vise screws are sold in, wood taps you can buy for the nut, Acme, trapezoidal, UNC and metric M. Or type your own and keep it under My threads.
- Right- or left-hand, up to 4 starts, and ends that fade out, stop in a groove or have a chamfer.
- Works with a V bit of the thread's angle (a small one steps its way down a deep groove), a narrower one, or a small flat end mill for Acme and trapezoidal. It shows the bit in the groove, how it will be cut and what size to make the nut.
- Start from a square blank: rough and finish it to a dowel, then thread it. One click makes the dowel the size the thread needs.
- The thread shows on the part in 3D, and Simulate checks it like everything else.
- **Before the first one:** check which way A turns (Settings › Machine), since a wrong setting makes a left-hand screw. Air-cut it, then try a short piece on scrap in its nut.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/threads.png" width="100%" alt="The Threads strategy open on the left: a 1-1/2 inch by 6 TPI wood tap size, a picture of the V bit in its groove, and every size to change. The threaded rod is in the 3D view, between the chuck and the tailstock."></p>
<p align="center"><sub>Threads: pick a size or type your own. The picture shows the bit in the groove, and the thread is on the part in 3D.</sub></p>

- **Split** shows the Profile and the 3D view together while you draw a shape, and the part in 3D follows the point you drag. Stacked or side by side, with a bar to give one more room.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/split-table-leg.png" width="100%" alt="Split view: the table leg’s outline with its sizes on top, and the same leg in 3D on the rotary underneath. It has a square top, one swell and a long taper."></p>
<p align="center"><sub>Split: the Table leg’s outline and the part it makes, together.</sub></p>

- **Flutes can have rounded ends**, a clean half circle with a sharp edge, or square ones, or be eased in as before (Part › Shape › Cross-sections › Ends). Shapes you already have stay as they were until you change it.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/fluted-column.png" width="100%" alt="A fluted column simulated, each flute ending in a clean half circle."></p>
<p align="center"><sub>The Fluted column, simulated: every flute stops in a clean half circle.</sub></p>

- **Save the part as a STEP file** for a CAD program (the ▾ beside Save project). Shapes drawn here come out as solids with real curved surfaces, not little triangles.
- **New shapes to start from:** French rolling pin, baseball bat and woodworking mallet. The spindle, candle stick and table leg are plainer and closer to the length you'd make them; the barley twist is longer too.
- **See a shape before you pick it:** point at one in the New shape or Start again from menu and the Profile and 3D views show it. Move away and yours is back.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/start-from.png" width="100%" alt="The New shape menu open with the pointer on Baseball bat: the Profile and 3D views show the bat, marked not used yet, while the part is still the candle stick."></p>
<p align="center"><sub>Pointing at Baseball bat shows it in both views. The part is still the candle stick until you click.</sub></p>

- **Zoom and move the Profile view:** scroll to zoom, drag the background to move, Fit to see it all.
- Edges on drawn shapes show crisply in 3D.
- Old toolpaths leave the 3D view as soon as a setting changes, so they can't be mistaken for the new ones.
- Toolpaths without Threads are the same as before.

**Also new if you have 0.17.0:** 0.18.0, 0.19.0 and 0.19.1 didn’t come out on their own, so what they added is in this release too: cross-sections on drawn shapes, the side panel’s tabs, and the keep-out zone checks.

**Try this: a twisted shape that isn’t round.** Draw an outline, then Part › Shape › Cross-sections › **+ Flat sides**. Set Sides to 3, Twist to 0.6 turns and Ease in over to 1.6″, and it winds out of a round foot. Oval, Waves, Reeds and Flutes twist the same way.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/twisted-shape.png" width="100%" alt="Split view of a twisted triangle: its outline and its twisting faces on top, the same shape in 3D underneath, and the Cross-sections settings on the left: Flat sides, 3 sides, 0.6 turns of twist, eased in over 1.6 inches."></p>
<p align="center"><sub>A twisted triangle. Its cross-section is set on the left, and both views follow.</sub></p>

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/twisted-simulated.png" width="100%" alt="The twisted triangle simulated: carved out of 3.5 inch square stock, its three faces winding from a round foot, still held at both ends."></p>
<p align="center"><sub>The same shape simulated, carved out of 3.5″ square stock.</sub></p>

**Since 0.2.0**
- 0.19.1: the checks say when the keep-out zones aren't round the rotary, and one click moves them or leaves them
- 0.19.0: the side panel has tabs (Part, CAM setups, Settings) with one section open at a time; checks mark their tab and take you to the setting
- 0.18.0: cross-sections on a drawn shape (flat sides, ovals, flutes, reeds and waves, twisted or not); Table leg, Barley twist, Fluted column and Oval handle to start from
- 0.17.0: Model… starts a drawn shape from the outline of an STL or STEP file; Flip ends for a drawn shape
- 0.16.0: draw a turned shape in the Profile view, no model needed (points, smooth curves, corners, handles), and see what the cutter can reach before generating; a new icon
- 0.15.3: Corners can carry on until square stock is round; Corners goes as deep beside the ends of the part as over it
- 0.15.2: the rotary drawn with ncSender's own model, keep-out zones as see-through boxes; flat Front, Top and End views (Ortho); the Keep-out Danger says how far the work zero moved and offers to move the zones; Save project asks where to save
- 0.15.1: roughing and Corners within 1/8″ of the jaws and to the end of the stock; room for the collet nut beside the ends; checks say where, what and how to fix it; Simulate marks each pass and stops at problems; probing with fewer pauses
- 0.15.0: lengths and feeds in any unit (1/4", 100ipm, sums), Up and Down step them, red for text that can't be read; Rotary CAM is GPL-3.0
- 0.14.1: relief beside an end of the part, so the collet nut can reach; a finishing pass that can't reach the part is a red Danger; no air cuts over corners Corners already took off

- 0.14.0: stickout and flute length kept in ncSender's Tool Library; Rotary CAM's own keep-out zones in ncSender Pro; X0 5/16″ in front of the jaws; headstock and tailstock edges taken from the spindle; the program checked against every keep-out zone; setups, Full or Rest and more than one setup per part (from 0.13.0, which didn't come out on its own)
- 0.12.0: Probe the chuck for the work zero; finishing along the grain; the same job on another computer; Simulate shows a finished part as finished; Parting does the tailstock end first, or one cut only
- 0.11.6: cutting past the rotary axis only where it’s needed; finishing and Indexed take any end mill; stepovers as a length or a %; Simulate shows parts open down the middle; Size the stock to fit the part
- 0.11.5: checks for stock that’s too thin or too short name the field and set it; Part starts at X includes the chuck end tenon; Parting cuts the tenons
- 0.11.4: a stock exactly as thick as *Part needs at least* no longer shows in red
- 0.11.3: with Tenons › *Chuck end only*, only the chuck tenon’s sizes show
- 0.11.2: the fine print on first open (and from the **beta** badge); a **Manual** link beside the version; on wide landscape screens the checks get a column right of the view that shuts to a strip
- 0.11.1: with a tapered ball, the whole-side pass never plunges below the part; Cancel always stops; the status clock keeps ticking; writing the program is a step of its own
- 0.11.0: Indexed can finish the whole side it faces (one even pass instead of spots)
- 0.10.0: dust collection / dust boot switch (off by default); a manual (MANUAL.md)
- 0.9.9: the A+ arrow in 3D follows the A direction setting
- 0.9.8: which way A turns is a Machine setting, with a Turn A +90° test
- 0.9.7: a program with Indexed asks which way A turns (wrong, Indexed cuts the opposite side)
- 0.9.6: progress you can follow, more cores, inch programs only with A set as rotary ($376), a note on calibrating A
- 0.9.5: the Z travel limit holds still while you shorten stickouts; what's left once every tool fits
- 0.9.4: one Z travel message with the most a tool may stick out and how to check it, stickout of the tool in the spindle, one stickout per tool number, stock length + clamping distance, live centre total length, the chuck end and tailstock end fade when they're in the way, silver / dark gray setup
- 0.9.3: Z not zeroed on the axis yet (or not homed) no longer blocks Generate
- 0.9.2: open windows pick up changes made on another computer before generating, loading or saving
- 0.9.1: programs stay inside the Z travel, stock at a glance in the header, version and update badge, settings that survive reopening and two computers
- 0.9.0: Indexed planning around 7× faster (own exact ball drop-cutter, drops on every worker), listed angles by default
- 0.8.0: work zero from a corner of the rotary (Move zero to the rotary axis), G-code zero marked in 3D, 4-jaw chuck, see-through spindle, tenon length
- 0.7.1: settings light up their part of the 3D setup with a dimension; headstock and tailstock reach front and back separately
- 0.7.0: collet nut, spindle and the rotary checked in every operation, per-tool stickout, tool changes routed round the rotary using ncSender's G54 / Manual Tool Changer / Safe Z, Simulate checks the holder, holder-aware Indexed angles
- 0.6.0: project files (.rcam), Indexed angles in 3D (see what each can reach, drag to change), scale / scale to fit the stock
- 0.5.0: Indexed (3+1) cleanup of what the rotary passes miss, tapered ball bits, tenons, what's left to clean shown in the simulation
- 0.4.0: Corners operation for square stock, Parting, Simulate, toolpaths that reach the ends of the part, no tool change for the same tool number
- 0.3.0: full-window layout, ncSender's units (inch fields and G20 programs), reopens where you left off, square / rectangular stock, colour-matched operation buttons, live 3D updates, tooltips, new icon
- 0.2.0: 3D view for placing the part, toolpaths drawn on the part, extra points on sharp features
