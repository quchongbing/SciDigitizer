export const fileAccept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp";
const maxBytes=80*1024*1024;
const ascii=(b,start,s)=>[...s].every((c,i)=>b[start+i]===c.charCodeAt(0));

// OS file pickers and drag sources can omit MIME or guess from a misleading
// suffix. Read only the header, never the full file just to choose a workspace.
export async function inspectImport(file) {
  if (!file?.size) return {error:"empty"};
  if (file.size>maxBytes) return {error:"large"};
  const b=new Uint8Array(await file.slice(0,1024).arrayBuffer());
  let type;
  if ([137,80,78,71,13,10,26,10].every((n,i)=>b[i]===n)) type="image/png";
  else if (b[0]===255 && b[1]===216 && b[2]===255) type="image/jpeg";
  else if (ascii(b,0,"RIFF") && ascii(b,8,"WEBP")) type="image/webp";
  else if (/(?:^|[\r\n])[\t ]*%PDF-\d\.\d\b/.test(new TextDecoder().decode(b))) type="application/pdf";
  if (!type) return {error:"unsupported"};
  return {kind:type==="application/pdf"?"pdf":"image",file:type===file.type ? file :
    new File([file],file.name,{type,lastModified:file.lastModified})};
}
