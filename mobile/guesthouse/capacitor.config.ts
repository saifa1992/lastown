import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = { appId: 'za.co.lastown.guesthouse', appName: 'Lastown Guest House', webDir: 'www', server: { url: 'https://YOUR-RENDER-SERVICE.onrender.com/mobile/login?app=guesthouse', cleartext: false, androidScheme: 'https' } };
export default config;
