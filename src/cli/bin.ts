#!/usr/bin/env node
import { installSignalHandlers, main } from './main.js';

installSignalHandlers();
await main(process.argv.slice(2));
