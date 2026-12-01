#!/usr/bin/env node
import {installCleanup} from './core';
import {main} from './cli';

installCleanup();
main().catch(error => {
    console.error(error.message ?? String(error));
    process.exitCode = 1;
});
