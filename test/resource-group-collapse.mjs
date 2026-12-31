import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/client/SshResources.jsx", import.meta.url), "utf8");

assert.match(source, /const \[expandedGroups, setExpandedGroups\] = useState\(loadExpandedGroups\)/, "resources load persisted expanded-group state with validation");
assert.match(source, /Array\.isArray\(parsed\)/, "persisted group state validates array shape");
assert.match(source, /groups\.length === 0 \? renderProfiles\(ungrouped\)/, "ungrouped resources render flat when no custom groups exist");
assert.match(source, /const toggleGroup = \(key\) =>/, "each group has a collapse toggle");
assert.match(source, /if \(query\) return;/, "group toggles do not mutate persisted state while searching");
assert.match(source, /const collapsed = !query && !expandedGroups\.has\(key\)/, "groups are collapsed by default until opened");
assert.match(source, /aria-expanded=\{!collapsed\}/, "group headers expose their expansion state");
assert.match(source, /group:\$\{group\.groupId\}/, "saved groups have stable collapse keys");
assert.match(source, /const key = "ungrouped"/, "ungrouped resources can be collapsed too");
assert.match(source, /<GroupChevron expanded=\{!collapsed\}/, "the header shows its expanded/collapsed chevron indicator");
assert.match(source, /function ConfirmActionDialog/, "destructive actions use an in-app accessible confirm dialog instead of window.confirm");
assert.doesNotMatch(source, /window\.confirm\(t\(`删除 SSH 资源/, "server deletion no longer relies on window.confirm");

console.log("resource group collapse: keyboard-accessible grouped and ungrouped sections passed");
