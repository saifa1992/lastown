import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = { appId: 'za.co.lastown.admin', appName: 'Lastown Administrator', webDir: 'www', server: { url: 'https://YOUR-RENDER-SERVICE.onrender.com/mobile/login?app=admin', cleartext: false, androidScheme: 'https' } };
export default config;
