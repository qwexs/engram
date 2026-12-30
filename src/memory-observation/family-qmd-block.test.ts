import {test,expect} from "bun:test";
import {familyQmdBlocked} from "./family-qmd-block";
const group="agent:main:telegram:group:-42:topic:12";
const bindings=[{runtimeSessionKey:"agent:main:*"}];
const missing=()=>{throw Error("missing exact-session collection")};
test("an absent family destination blocks only until the next successful probe",()=>{
 expect(familyQmdBlocked("main",group,bindings,missing)).toBe(true);
 expect(familyQmdBlocked("main",group,bindings,()=>true)).toBe(false);
 expect(familyQmdBlocked("main",group,[...bindings,{runtimeSessionKey:group}],missing)).toBe(false);
 expect(familyQmdBlocked("main",group,[],missing)).toBe(false);
 expect(familyQmdBlocked("other",group,bindings,missing)).toBe(false);
 expect(familyQmdBlocked("main","agent:main:telegram:direct:42",bindings,missing)).toBe(false);
 expect(()=>familyQmdBlocked("main",group,bindings,()=>{throw Error("registry invalid")})).toThrow("registry invalid");
});
