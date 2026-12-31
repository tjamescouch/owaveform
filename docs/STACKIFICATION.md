# The stackification of silicon

**Stackification** (of silicon): getting more computing out of a chip by building upwards, in stacked layers, instead of only shrinking what sits on one flat layer.

A name proposed by James Couch on 31 December 2026.

## Why it needs a name

For decades, chips improved mostly by fitting smaller parts onto a flat surface. That is getting harder. Flat is not the only direction, though: memory, logic and whole chips can be stacked and wired together vertically. The industry already does this under many names, such as 3D ICs, chip stacking and 3D packaging. Stackification names the overall shift.

## The borrowed word

Mathematicians already use the word. In algebraic geometry, [stackification](https://stacks.math.columbia.edu/tag/02ZM) turns a structure whose local pieces may not glue together properly into one whose pieces do, called a stack.

The chip meaning is a separate one, and the link is only an analogy. It is a good one, though: a stacked chip also works only if its separately made pieces agree where they meet.

## What it means for owaveform

owaveform simulates what a design does over time, and its gate timing is for the ECP5, an ordinary FPGA. Stacking a design does not change its logic, but it does change its timing: vertical connections can be much shorter than long wires across a chip. owaveform does not model layers or the connections between them today.
