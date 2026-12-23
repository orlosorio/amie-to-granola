#!/usr/bin/env node
// Stands in for the browser during tests: follows the sign-in link to the local callback.
await fetch(process.argv[2], { redirect: 'follow' }).then((r) => r.text()).catch(() => {});
