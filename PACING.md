# Pacing: what a rule can judge, and what it cannot

A question that comes up whenever a programmatic pipeline starts producing real volume: *the video is technically
correct and the pacing is still bad. Can a linter fix that?*

Partly. It is worth being precise about which part, because the honest answer is the reason creative-lint exists
in the shape it does.

## creative-lint makes no taste calls

Nothing here judges whether a video is well paced. There is no rule for "this shot is too long", no reading-time
check, no retention heuristic. Those are judgement, they depend on the audience and the claim being made, and a
rule that guessed at them would be wrong often enough to be ignored, which is worse than having no rule.

What the frame probe judges is narrower: things that are **measurably broken**, or that **contradict what the code
itself declares**. An element resting half off-canvas. A flash frame. A duplicated frame. Two tweens fighting over
one property. A declared duration whose parts do not sum to it.

## But some of what reads as "bad pacing" is actually a bug

This is the useful overlap. Several faults that a viewer experiences as bad pacing are not taste at all, they are
mechanical, and those do have rules:

| What it feels like | What it actually is | Rule |
| --- | --- | --- |
| "It stutters" | a duplicated frame, or a half-rate move | `freeze-frame` |
| "Something hitches mid-move" | back-to-back tweens that ease out to rest and in again, so the element stops dead while still travelling | `tween-waypoint-stop`, `eased-waypoint-stop`, `momentum-reset` |
| "It feels mechanical, like a slideshow" | constant-speed motion with no easing | `linear-motion` |
| "Nothing overlaps, it just queues" | three or more sibling animations strictly back-to-back with no overlap | `sequential-siblings` |
| "It's twitchy" | repeated frame-to-frame direction flips, often a second writer on the same property | `jitter`, `clock-animation` |
| "The cut feels wrong" | an element disappears while its motion is still settling, or a matched element jumps across the cut | `unsettled-at-cut`, `match-cut-continuity` |
| "The timing drifts from the plan" | a declared duration and the sum of its parts disagree | `series-duration-mismatch` |

None of those is an opinion. Each one is arithmetic over a timeline, or a comparison between neighbouring frames,
and each one is reported with the element's `file:line:column`, the frame range, the measured values and a fix.

So the split is: the faults above are caught by a rule, on every save, in seconds, without rendering. Whether the
hook lands on the right beat, whether the video earns its length, and what order the beats go in stay with a person.

## Why that split is the point

The reason to automate the mechanical half is not that it is the hard half. It is that it is the half that eats the
attention you need for the hard half. A reviewer who is hunting for a one-frame flash is not thinking about whether
the edit is any good. Once the measurable faults are caught by a rule, the review is about pacing and story, which
is the only part that actually needed a human.

## Getting timing out of feel and into something you can change

Two habits make pacing editable rather than mysterious, independent of this tool:

**Drive motion from progress, not from frame numbers.** An effect written as a function of its own progress from 0
to 1 restretches correctly when the duration changes. One hard-coded to frames has to be rewritten every time the
cut moves, which is how pipelines end up with timing nobody dares touch.

**Change one rule per retention read, not the template.** Ship, read where attention drops, and adjust the single
timing decision that governs that moment. A pipeline is the only kind of edit where that is possible, because the
decision exists somewhere you can edit it, instead of living in somebody's hands.

---

Written by [David Adeyemi](https://www.davidade.xyz/). See the [README](README.md) for the full rule list and the
[Limits](README.md#limits) section for what the probe cannot see.
