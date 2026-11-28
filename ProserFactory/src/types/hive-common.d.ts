// Factory compiles with classic Node resolution, which ignores package
// `exports`. These map the published subpaths to their declarations; the
// runtime resolves the same subpaths through `exports` (require(esm)).
declare module '@hivemagnus/hive-common/audit' {
  export * from '@hivemagnus/hive-common/dist/audit/index';
}
declare module '@hivemagnus/hive-common/oathweave' {
  export * from '@hivemagnus/hive-common/dist/oathweave/index';
}
