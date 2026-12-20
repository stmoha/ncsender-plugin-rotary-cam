## Rotary CAM 0.16.0 (beta)

Simultaneous 4th-axis CAM inside ncSender: open an STL or STEP part or draw a turned shape, rough and finish it around the A axis, clean up what the rotary passes can't reach with indexed passes, simulate it against the stock, and load the G-code straight into ncSender. Install it from ncSender › Settings › Plugins, or with the ZIP below (Install Plugin); updates show there as *Update available*. New to it? Read the [manual](https://github.com/stmoha/ncsender-plugin-rotary-cam/blob/main/MANUAL.md) before the first carve, and air-cut the first program on a new setup.

**New in 0.16.0**
- **Draw a turned shape, no model needed.** **New shape ▾** beside Open… starts a Dowel, Taper, Spindle, Candle stick, Vase or Pawn, and it becomes the part: stock, tenons, every strategy, the checks, Simulate and project files work as they do for a file. Its outline is set in the new **Profile** view: drag a point, or type its **X** along the part and its distance from the rotary axis (or the diameter) right on the drawing or in Part › Shape, fractions included. Double-click the outline to add a point, double-click a point to make it a smooth curve or a sharp corner; two sharp points at the same X make a square shoulder. Undo takes back the last change.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/draw-shape-simulated.png" width="700" alt="The same vase simulated: carved out of the square stock, smooth from foot to lip, still held at both ends."></p>
<p align="center"><sub>A vase drawn in Rotary CAM, simulated: no STL or STEP file anywhere</sub></p>

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/draw-shape-roughing.png" width="700" alt="The same vase in 3D on ncSender’s K12-100 rotary, the orange roughing spiral wrapped round it."></p>
<p align="center"><sub>The same vase’s roughing, in 3D on the rotary</sub></p>

- **Handles, when Smooth and Sharp aren’t enough.** **Handles** gives the chosen point two handles you drag in the drawing: turn one to change which way the outline runs there, pull it out for a fuller curve. They stay in one line until you turn **In line** off (or hold Alt while dragging), which makes a corner with a curve on each side. Their slope and reach can be typed in Part › Shape. Two points with handles are enough for a quarter of a ball.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/draw-shape-handles.png" width="700" alt="The Profile view in dark mode: a vase drawn in Rotary CAM, seen from the side in 3 inch square stock, with every point’s distance from the axis written on it. The chosen point has two handles, and their slope and reach are typed on the left."></p>
<p align="center"><sub>One point’s handles make the vase’s belly; their slope and reach can be typed on the left</sub></p>

- **See what the cutter can reach before you generate.** Point at the Profile view and the finishing cutter sits on the outline there. Where it can’t get all the way in (a groove narrower than the bit, the inside of a square shoulder cut with a ball), the wood it leaves is drawn red and a check says where and how much. Another check warns of a place thinner than 3/8″.

<p align="center"><img src="https://raw.githubusercontent.com/stmoha/ncsender-plugin-rotary-cam/main/docs/images/draw-shape-reach.png" width="700" alt="A pawn in the Profile view with the 1/4 inch ball sitting on its neck. The wood the ball can’t get to, under the head and under the collar, is red, and the check on the right says where and how much."></p>
<p align="center"><sub>The 1/4″ ball sitting on a pawn’s neck: what it can’t get to is red</sub></p>

- **A new icon.**

**Since 0.2.0**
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
