// Small, original PDF operators for the geometry and browser regressions.
// No external fixture, fonts, library, or network is needed.
import { deflateSync } from "node:zlib";

function assemblePdf(pages) {
  const objects = [Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),null];
  for (const { content, rotation=0 } of pages) {
    const stream=deflateSync(content);
    const id=objects.length+1;
    objects.push(Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 440 320] "+
      "/Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Rotate "+
      rotation+" /Contents "+(id+1)+" 0 R >>"));
    objects.push(Buffer.concat([Buffer.from("<< /Length "+stream.length+" /Filter /FlateDecode >>\nstream\n"),
      stream,Buffer.from("\nendstream")]));
  }
  const kids=pages.map((_,i)=>(i*2+3)+" 0 R").join(" ");
  objects[1]=Buffer.from("<< /Type /Pages /Kids ["+kids+"] /Count "+pages.length+" >>");
  const buffers=[Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n","latin1")];
  const offsets=[];
  let length=buffers[0].length;
  objects.forEach((data,i)=>{
    offsets.push(length);
    const bytes=Buffer.concat([Buffer.from((i+1)+" 0 obj\n"),data,Buffer.from("\nendobj\n")]);
    buffers.push(bytes); length+=bytes.length;
  });
  buffers.push(Buffer.from("xref\n0 "+(objects.length+1)+"\n0000000000 65535 f \n"+
    offsets.map(n=>String(n).padStart(10,"0")+" 00000 n \n").join("")+
    "trailer\n<< /Root 1 0 R /Size "+(objects.length+1)+" >>\nstartxref\n"+length+"\n%%EOF\n"));
  return Buffer.concat(buffers);
}

export const mainCrop={left:19,top:19,right:421,bottom:301};
export const insetCrop={left:260,top:63,right:370,bottom:155};
export const dashStarts=Array.from({length:12},(_,i)=>40+30*i);
export const holes=dashStarts.map(x=>[x+4,x+10]);

function mainPage(evenOdd) {
  const dash = (x,y,w,h) => [x,y,w,h,"re"].join(" ");
  const hollowDash = x => dash(x,180,14,1)+" "+
    (evenOdd ? dash(x+4,180.25,6,.5) : dash(x+10,180.25,-6,.5));
  return [
    "0 G .45 w 20 20 400 280 re S",
    "0 .6 0 RG 30 44 m 160 78 l 290 49 l 405 68 l S",
    "0 0 1 rg 35 95 370 .55 re f",
    "0 g "+dashStarts.map(x=>dash(x,125,14,1)).join(" ")+" f",
    // Both fill rules create the same hole geometry. The control beneath
    // uses the nonzero rule with same-direction subpaths and has no holes.
    "1 .5 0 rg "+dashStarts.map(hollowDash).join(" ")+(evenOdd ? " f*" : " f"),
    "0 .55 .65 rg "+dashStarts.map(x=>dash(x,150,14,1)+" "+dash(x+4,150.25,6,.5)).join(" ")+" f",
    "0 G 260 165 110 92 re S",
    "1 0 0 RG 271 175 m 303 201 l 328 244 l 359 199 l S",
  ].join("\n");
}

function densePage() {
  const line=y=>{
    const points=[];
    for (let i=0;i<101_000;i++) {
      const x=(25+390*i/100_999).toFixed(4);
      const yy=(y+6*Math.sin(i/3200)).toFixed(4);
      points.push(x+" "+yy+(i ? " l" : " m"));
    }
    return points.join("\n")+" S";
  };
  return "0 .6 0 RG 25 190 m 220 235 l 415 200 l S\n"+
    "0 0 1 RG "+line(130)+"\n.6 0 .5 RG "+line(90)+"\n1 0 0 RG "+line(55);
}

export const circleCenters=[[60,215],[120,177],[184,230],[308,192]];
// Two panels on each of two pages. Repeated colors and operator IDs must
// not collapse four independently calibrated series into one.
export function projectFixturePdf() {
  const content=[0,210].map(dx=>`q 1 0 0 1 ${dx} 0 cm 0 G .5 w 20 30 170 230 re S
    0 0 1 RG 40 60 m 92 170 l 156 115 l S Q`).join("\n");
  return assemblePdf([{content},{content}]);
}
export const squareCenters=[[80,248],[145,229],[222,199]];
export const vectorLegendBox={left:331,top:96,right:353,bottom:113};

function markerPage() {
  const circle=(x,y,r=3)=>{
    const k=r*.55228475;
    const to=([a,b])=>(x+a).toFixed(5)+" "+(y+b).toFixed(5);
    return [to([r,0])+" m",[[r,k],[k,r],[0,r]], [[-k,r],[-r,k],[-r,0]],
      [[-r,-k],[-k,-r],[0,-r]], [[k,-r],[r,-k],[r,0]]]
      .map((s,i)=>i ? s.map(to).join(" ")+" c" : s).join(" ")+" h";
  };
  const square=(x,y)=>[x-3,y-3,6,6,"re"].join(" ");
  const diamond=(x,y)=>`${x} ${y+4} m ${x-4} ${y} l ${x} ${y-4} l ${x+4} ${y} l h`;
  const cross=(x,y)=>`${x-3} ${y-3} m ${x+3} ${y+3} l ${x-3} ${y+3} m ${x+3} ${y-3} l`;
  const label=(x,y,s)=>`0 g BT /F1 9 Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET`;
  return [
    "0 G .5 w 20 20 400 280 re S",
    // The series line has vertices that do not correspond to data markers.
    "0 0 1 RG 60 105 m 90 140 l 120 143 l 155 108 l 184 90 l 251 114 l 308 128 l S",
    "0 0 1 rg "+circleCenters.map(([x,top])=>circle(x,320-top)).join(" ")+" f",
    "0 0 1 rg "+circle(120,143)+" f", // same-color redraw, not a second point
    "q 75 110 20 20 re W n 0 0 1 rg "+circle(74,120)+" f Q", // cut marker whose center was clipped
    "1 0 0 rg "+squareCenters.slice(0,2).map(([x,top])=>square(x,320-top)).join(" ")+" f",
    "q 0 1 -1 0 222 121 cm 1 0 0 rg "+square(0,0)+" f Q", // transformed local marker
    "0 .6 0 rg "+diamond(72,194)+" "+diamond(155,205)+" f",
    ".6 0 .6 RG "+cross(245,79)+" "+cross(298,88)+" S",
    ".6 0 .6 RG 105 93 m 105 120 l 103 93 m 107 93 l 103 120 m 107 120 l S", // error bar
    label(195,87,"Note"), // an isolated data annotation must not remove the dot
    // Unboxed legend: one series with a line sample, one scatter-only row.
    "0 0 1 RG 309 270 m 331 270 l S",
    "0 0 1 rg "+circle(320,270)+" f", label(341,267,"Line with dots"),
    "1 0 0 rg "+square(320,251)+" f", label(341,248,"Scatter"),
    // Boxed one-row legend for the diamonds.
    "0 G 231 239 70 21 re S",
    "0 .6 0 rg "+diamond(245,250)+" f",label(257,247,"Diamonds"),
    // A symbol-only key is ambiguous. The user can exclude it with a box.
    "0 0 1 rg "+circle(342,216)+" f",
  ].join("\n");
}

// Same visible marker series, emitted using different PDF drawing idioms.
function equivalentMarkers(alternate) {
  const symbol=(x,y,op)=>`q 1 0 0 1 ${x} ${y} cm ${op} Q`;
  const solid="-2 -2 4 4 re f";
  const diamond=alternate ? ".5 .5 -.5 .5 0 0 cm "+solid : "0 -2 m 2 0 l 0 2 l -2 0 l h f";
  const ring="-2 -2 4 4 re -1 -1 2 2 re f*";
  const reverse="-2 -2 4 4 re 1 -1 -2 2 re f";
  const stroke="1 w -1.5 -1.5 3 3 re S";
  return [
    "0 0 1 rg 0 0 1 RG",
    symbol(50,90,solid), symbol(70,100,"-2 -2 4 4 re -1 -1 2 2 re f"), // solid nonzero
    symbol(120,115,diamond), symbol(140,125,diamond),
    symbol(85,106,alternate ? ring : stroke), symbol(100,109,alternate ? reverse : stroke),
    symbol(160,131,stroke), // same open series even when paint operators differ within one file
    symbol(150,160,"-2 -2 4 4 re -2 -2 4 4 re f*"), // identical contours cancel: no marker
    ...(alternate ? ["0 G .4 w 60 80 75 55 re S"] : []), // annotation, no separate axes/clip
    "0 G 250 140 85 60 re S", // actual inset: its data use this clip
    "q 250 140 85 60 re W n",symbol(275,160,solid),symbol(295,180,solid),"Q",
  ].join("\n");
}

export function regressionPdf() {
  return assemblePdf([
    { content:mainPage(true) },
    { content:mainPage(false) },
    { content:densePage() },
    { rotation:90, content:[
      "q 30 40 150 140 re W n",
      "0 0 1 RG 10 30 m 95 95 l 210 205 l S",
      "10 174 m 105 80 l 210 52 l S Q",
    ].join("\n") },
    { content:markerPage() },
    { content:[
      "0 0 1 rg 37 97 6 6 re 77 97 6 6 re f",
      "0 0 1 RG 37 97 6 6 re S", // separately painted rim of a filled marker
      "0 0 1 RG 37 157 6 6 re 77 157 6 6 re S",
      "0 0 1 rg 112 151 10 10 re 142 151 10 10 re f", // same color and shape, different size
      "0 G 266 100 m 274 100 l 270 96 m 270 104 l 306 140 m 314 140 l 310 136 m 310 144 l S",
      "1 0 1 rg 196 196 8 8 re 198 198 4 4 re 226 196 8 8 re 228.125 198 4 4 re f*",
    ].join("\n") },
    {content:equivalentMarkers(false)}, {content:equivalentMarkers(true)},
  ]);
}
