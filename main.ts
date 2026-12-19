import { runBot } from './vendor/makefun-bot.ts';
import { createPumpV3Bot, DEFAULT_CONFIG } from './strategy.ts';

await runBot(createPumpV3Bot(DEFAULT_CONFIG));
