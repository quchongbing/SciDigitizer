import test from "node:test";
import assert from "node:assert/strict";
import {projectRecord,readProject,MAX_PANELS} from "./project.mjs";

const source={name:"paper.pdf",pages:2,sha256:"8".repeat(64)};
function example() {
  const axis=()=>({scale:"linear",points:[{pixel:null,value:null},{pixel:null,value:7}]});
  const work={rect:{top:1,bottom:9,left:1,right:8},axes:{x:axis(),y:axis(),yr:axis()},
    curveAxes:[],curveNames:[],selected:[],targetKind:"paths",excludedAreas:[],dualY:false,autoLegend:true,
    zoom:"1",scroll:[0,0],calibrationOpen:false,csvPreference:null,selectedTick:null,showAll:false,snap:true};
  return projectRecord(source,[{id:1,page:1,name:"A",work}],1);
}
test("incomplete calibration is a valid draft and moving/renaming the PDF is safe",()=>{
  const p=example();
  assert.deepEqual(readProject(JSON.parse(JSON.stringify(p)),{...source,name:"renamed.pdf"}),p.panels);
});
test("another PDF, page count or unsupported file format cannot replace a project",()=>{
  for (const other of [{...source,sha256:"0".repeat(64)},{...source,pages:3},null])
    assert.throws(()=>readProject(example(),other),/source/);
  for (const bad of [null,{}, {...example(),version:2}]) assert.throws(()=>readProject(bad,source),/format/);
});
test("malformed subplots are rejected before restore",()=>{
  for (const change of [p=>p.active=3,p=>p.panels.push(p.panels[0]),p=>p.panels[0].page=3,
    p=>p.panels=Array(MAX_PANELS+1).fill(p.panels[0]),p=>p.panels[0].work.axes.x.points[0]={pixel:5,value:1,position:[4,3]},
    p=>p.panels[0].work.selected=[-1,-1],p=>p.panels[0].work.curveAxes=[[1,"right?"]],
    p=>p.panels[0].work.rect.right=0,p=>p.panels[0].work.selectedTick={axis:"invalid",index:0}]) {
    const p=example(); change(p); assert.throws(()=>readProject(p,source),/panels/);
  }
});
