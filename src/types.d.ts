declare module "picomatch" {
  function picomatch(glob: string | string[]): (input: string) => boolean;
  export = picomatch;
}
