// Import this in a test that counts every coin: rescue coins (services/rescue.ts) stay out of it. Their own test is rescue-stake.test.ts.
import { RescueService } from '../src/services/rescue.js';

RescueService.prototype.pay = async () => null;
