interface LoaderContext {
  resourcePath: string;
  getOptions(): { projectDir: string };
  async(): (error: Error | null, result?: string) => void;
}

export = function(this: LoaderContext, source: string) {
  const callback = this.async();
  const file = this.resourcePath, { projectDir } = this.getOptions();
  import("./instrument.js").then(({ instrumentSource }) => {
    try { callback(null, instrumentSource(source, file, projectDir)); }
    catch (error) { callback(error instanceof Error ? error : new Error(String(error))); }
  }, (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))));
};
