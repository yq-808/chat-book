import assert from "node:assert/strict";
import { test } from "node:test";
import { enabledModules, type ModuleDef } from "./modules.js";

const ALL: ModuleDef[] = [
  { id: "pick", title: "Pick" },
  { id: "notebook", title: "Notebook" },
  { id: "marks", title: "Marks" },
];

const ids = (mods: ModuleDef[]): string[] => mods.map((m) => m.id);

test("everything is on by default", () => {
  assert.deepEqual(ids(enabledModules(ALL, {})), ["pick", "notebook", "marks"]);
});

test("an allowlist keeps only what it names, in registry order", () => {
  assert.deepEqual(ids(enabledModules(ALL, { MODULES_ENABLED: "marks,pick" })), [
    "pick",
    "marks",
  ]);
});

test("a denylist drops only what it names", () => {
  assert.deepEqual(ids(enabledModules(ALL, { MODULES_DISABLED: "marks" })), [
    "pick",
    "notebook",
  ]);
});

test("a misspelled name throws instead of being ignored", () => {
  // The whole failure mode worth guarding: the operator believes the module is
  // off, and it is still running.
  assert.throws(
    () => enabledModules(ALL, { MODULES_DISABLED: "makrs" }),
    /unknown module\(s\): makrs/
  );
});

test("setting both lists is refused", () => {
  assert.throws(
    () => enabledModules(ALL, { MODULES_ENABLED: "pick", MODULES_DISABLED: "marks" }),
    /not both/
  );
});

test("a duplicate module id is refused at boot", () => {
  assert.throws(
    () => enabledModules([...ALL, { id: "pick", title: "Pick again" }], {}),
    /Duplicate module id: pick/
  );
});

test("blank and whitespace-only settings mean 'unset'", () => {
  assert.deepEqual(ids(enabledModules(ALL, { MODULES_ENABLED: "  " })).length, 3);
});
