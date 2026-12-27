export function normalizedLicense(text:string):string;
export function createLicenseCatalog(entries: readonly {text:string;license?:unknown}[]): {
  bodies: ReadonlyMap<string,string>;
  split(text:string,license?:unknown): {whole:string} | {prefix:string;ref:string};
  lines(text:string,owner:string,license?:unknown): string[];
  sharedLines(): string[];
};
export function verifyRenderedLicenseCatalog(markdown:string,entries:readonly {owner:string;texts:readonly string[]}[]): {
  packages:number;originals:number;sharedBodies:number
};
