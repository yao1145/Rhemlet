import type {LocalCompileResult,LocalNode} from '../../local/types';

/** Plain compiler data only: no executable values, class instances or cycles. */
type Primitive = string | number | boolean | null | undefined;
type Entry = [key:string,reference:number];
type RecordData = [0,Primitive] | [1,length:number,entries:Entry[]] | [2,entries:Entry[]];
export interface FlatCompiledData {version:'flat-v1';records:RecordData[]}
export const FLAT_COMPILED_DATA_PROTOCOL = 'flat-v1';

function isPrimitiveValue(value: unknown): value is Primitive {
  if (value === null) return true;
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' || type === 'undefined';
}

/** Keep ordinary documents on the patch transport. A checked baseline can skip identical roots. */
export function needsFlatCompileResult(result:LocalCompileResult,shallowRoots?:readonly LocalNode[]):boolean {
  if(!result.ok)return false;
  const nodes:LocalNode[]=[];
  const depths:number[]=[];
  const roots=result.document.nodes;
  for(let index=0;index<roots.length;index++) {
    const node=roots[index];
    if(node!==shallowRoots?.[index]){nodes.push(node);depths.push(0);}
  }
  while(nodes.length){
    const node=nodes.pop()!;
    const depth=depths.pop()!;
    if(depth>=100)return true;
    const children=node.children;
    if(children&&children.length>0){
      const nextDepth=depth+1;
      for(let i=0;i<children.length;i++){nodes.push(children[i]);depths.push(nextDepth);}
    }
  }
  return false;
}

/** Flat record references keep structured clone depth constant, even on older V8. */
export function encodeFlatCompiledData(value:unknown):FlatCompiledData {
  const records:RecordData[]=[],seen=new Map<object,number>();
  // Adjacent input/record pairs avoid one work-item allocation per object.
  const pending:(object|RecordData)[]=[];
  const reference=(item:unknown):number=>{
    if(item!==null&&typeof item==='object'){
      const existing=seen.get(item);if(existing!==undefined)return existing;
      const index=records.length;
      const record:RecordData=Array.isArray(item)?[1,item.length,[]]:[2,[]];
      seen.set(item,index);records.push(record);pending.push(item,record);return index;
    }
    if(!isPrimitiveValue(item))throw new TypeError('Unsupported compiler wire value');
    const index=records.length;records.push([0,item]);return index;
  };
  reference(value);
  while(pending.length){
    const record=pending.pop() as RecordData;
    const input=pending.pop() as object;
    if(record[0]===1){
      const entries=record[2];
      const arr=input as unknown[];
      for(let i=0;i<arr.length;i++){
        if(Object.hasOwn(arr,i))entries.push([String(i),reference(arr[i])]);
      }
    }else{
      const entries=record[1] as Entry[];
      const rec=input as Record<string,unknown>;
      for(const key in rec){
        if(Object.hasOwn(rec,key))entries.push([key,reference(rec[key])]);
      }
    }
  }
  return {version:FLAT_COMPILED_DATA_PROTOCOL,records};
}

/** Reject malformed graphs before publishing any decoded result. */
export function decodeFlatCompiledData(value:unknown):unknown|null {
  if(!value||typeof value!=='object')return null;
  const wire=value as Partial<FlatCompiledData>;
  if(wire.version!==FLAT_COMPILED_DATA_PROTOCOL||!Array.isArray(wire.records)
    ||wire.records.length===0||wire.records.length>2_000_000)return null;
  const records=wire.records,output:unknown[]=new Array(records.length),edges:number[][]=new Array(records.length);
  let properties=0;
  for(let i=0;i<records.length;i++){
    const record=records[i];
    if(!Array.isArray(record))return null;
    if(record[0]===0){
      if(record.length!==2||!isPrimitiveValue(record[1]))return null;
      output[i]=record[1];edges[i]=[];continue;
    }
    const array=record[0]===1;
    if(!array&&record[0]!==2)return null;
    if(record.length!==(array?3:2))return null;
    if(array&&(!Number.isSafeInteger(record[1])||(record[1] as number)<0||(record[1] as number)>1_000_000))return null;
    const entries=array?record[2]:record[1];
    if(!Array.isArray(entries))return null;
    const keys=new Set<string>(),references:number[]=[];
    for(let e=0;e<entries.length;e++){
      const entry=entries[e];
      if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=='string'
        ||!Number.isSafeInteger(entry[1])||entry[1]<0||entry[1]>=records.length||keys.has(entry[0]))return null;
      if(array&&(entry[0]==='length'||!/^(0|[1-9][0-9]*)$/.test(entry[0])||Number(entry[0])>=(record[1] as number)))return null;
      keys.add(entry[0]);references.push(entry[1]);
      if(++properties>4_000_000)return null;
    }
    output[i]=array?new Array(record[1] as number):{};edges[i]=references;
  }
  // A forged cyclic graph would make downstream syntax-tree walkers loop.
  const state=new Uint8Array(records.length),stackIndex=[0],stackChild=[0];
  state[0]=1;let visited=1;
  while(stackIndex.length){
    const top=stackIndex.length-1,children=edges[stackIndex[top]],childPos=stackChild[top];
    if(childPos===children.length){state[stackIndex[top]]=2;stackIndex.pop();stackChild.pop();continue;}
    stackChild[top]=childPos+1;
    const index=children[childPos];
    if(state[index]===1)return null;
    if(state[index]===0){state[index]=1;visited++;stackIndex.push(index);stackChild.push(0);}
  }
  if(visited!==records.length)return null;
  for(let i=0;i<records.length;i++){
    const record=records[i];if(record[0]===0)continue;
    if(record[0]===1){
      const arr=output[i] as unknown[],entries=record[2];
      for(let e=0;e<entries.length;e++){
        const entry=entries[e];
        arr[Number(entry[0])]=output[entry[1]];
      }
    }else{
      const obj=output[i] as Record<string,unknown>,entries=record[1] as Entry[];
      for(let e=0;e<entries.length;e++){
        const key=entries[e][0],val=output[entries[e][1]];
        if(key==='__proto__')Object.defineProperty(obj,key,{value:val,enumerable:true,writable:true,configurable:true});
        else obj[key]=val;
      }
    }
  }
  return output[0];
}
