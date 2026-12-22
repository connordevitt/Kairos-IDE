// Test-only SQL seed/query module for project-lifecycle.test.mjs.
export const handlers = {
  "test.exec"(tx, raw) {
    const { sql, params = [] } = raw;
    return tx.run(sql, ...params);
  },
};

export const queries = {
  "test.get"(db, raw) {
    const { sql, params = [] } = raw;
    return db.get(sql, ...params) ?? null;
  },
};
