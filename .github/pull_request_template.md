<!--
Title: Conventional Commits, `type(scope): summary`, one sentence. The PR is
squash-merged, so the title becomes the commit on master.
-->

## Problem

<!-- The problem in a sentence or two: what a Java program does on java-web
and what HotSpot does instead, or what is slow and by how much. -->

## Change

<!-- How this fixes it, and the behavior changes. If it spans the VM, the
natives and the page API, say why each part is needed for the same fix. -->

## Verification

<!-- What you ran and what you saw: programs compared with HotSpot, OpenJDK
tests added to passing.txt, ephemeral repro output. For performance work, the
numbers (median and spread, master against the branch). "Tests kept: none" is
fine when no permanent test is warranted. State anything you could not check. -->

## Noticed, not fixed

<!-- Problems found along the way that this PR leaves alone. Delete this
section if there are none. -->
