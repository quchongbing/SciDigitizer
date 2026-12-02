"""Independent MuPDF reference for the Moldabekov et al. Fig. 3 regression."""
import json
import subprocess
import sys
import xml.etree.ElementTree as ET


def mapped(transform, x, y):
    a, b, c, d, e, f = map(float, transform.split())
    return (a*x+c*y+e, b*x+d*y+f)


def commands(element):
    for e in element:
        if e.tag == "closepath":
            yield ("Z",)
        elif e.tag in ("moveto", "lineto", "curveto"):
            xy = [v for i in ("123" if e.tag == "curveto" else ("",))
                  for v in mapped(element.get("transform"), float(e.get("x"+i)), float(e.get("y"+i)))]
            yield ({"moveto": "M", "lineto": "L", "curveto": "C"}[e.tag], *xy)
        else:
            raise ValueError(f"Unsupported MuPDF trace command: {e.tag}")


def find(parent, clips=()):
    for e in parent:
        if e.tag == "structure":
            yield from find(e, clips)
        elif e.tag.startswith("clip_"):
            clips += (e,)
        elif e.tag == "pop_clip":
            clips = clips[:-1]
        elif e.tag == "stroke_path" and clips and e.get("colorspace") == "DeviceRGB":
            points = list(commands(clips[-1])) if clips[-1].tag == "clip_path" else []
            if [p[0] for p in points] != ["M", "L", "L", "L", "Z"]:
                continue
            xs, ys = zip(*(p[1:] for p in points[:-1]))
            box = [min(xs), min(ys), max(xs), max(ys)]
            if any(abs(a-b) > .002 for a, b in zip(box, [353.162,85.459,526.079,211.505])):
                continue
            color = "#" + "".join(f"{round(255*float(c)):02x}" for c in e.get("color").split())
            yield dict(color=color, commands=list(commands(e)), width=float(e.get("linewidth")),
                       dash=list(map(float, e.get("dash", "").split())), clip=box)


if __name__ == "__main__":
    xml = subprocess.run(["mutool","draw","-F","trace","-o","-",sys.argv[1],"5"],
                         check=True, stdout=subprocess.PIPE).stdout
    records = list(find(ET.fromstring(xml).find("page")))
    if len(records) != 4 or {e["color"] for e in records} != {"#000000","#0000ff","#ff8c00","#ff0000"}:
        raise ValueError("Expected four MuPDF strokes sharing the Fig. 3 clip")
    print(json.dumps(records))
