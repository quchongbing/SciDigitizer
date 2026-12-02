import test from "node:test";
import assert from "node:assert/strict";
import {inspectImport} from "./file-import.mjs";

test("route by bytes, even without an extension or with the wrong MIME",async()=>{
  for (const [content,type,kind] of [
    ["%PDF-1.7\n","application/pdf","pdf"],["\uFEFF%PDF-2.0\n","application/pdf","pdf"],
    [Uint8Array.of(137,80,78,71,13,10,26,10),"image/png","image"],
    [Uint8Array.of(255,216,255,224),"image/jpeg","image"],
    ["RIFF1234WEBPVP8 ","image/webp","image"],
  ]) {
    const original=new File([content],"paper.pdf",{type:"application/octet-stream"});
    const result=await inspectImport(original);
    assert.equal(result.kind,kind); assert.equal(result.file.type,type);
    assert.deepEqual(await result.file.arrayBuffer(),await original.arrayBuffer());
    const named=new File([content],"no-extension",{type});
    assert.equal((await inspectImport(named)).file,named);
  }
});

test("reject empty, excessive or unsupported content before switching workspace",async()=>{
  for (const [content,error] of [["","empty"],["read about %PDF-1.7","unsupported"],["RIFF1234WAVE","unsupported"]]) {
    assert.deepEqual(await inspectImport(new File([content],"paper.pdf",{type:"application/pdf"})),{error});
  }
  assert.deepEqual(await inspectImport({size:80*1024*1024+1}),{error:"large"});
});
