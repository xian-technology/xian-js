import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

// The workflow checks out this sibling at the immutable release-manifest ref.
for(const file of ["xian_matrict_n50.wasm","NOTICE.txt"]){
  const distributed=new URL("../packages/client/assets/"+file,import.meta.url);
  const source=new URL("../../xian-contracting/packages/xian-matrict/wasm/"+file,import.meta.url);
  assert.ok(readFileSync(distributed).equals(readFileSync(source)),file+" differs from the pinned contracting build");
}
