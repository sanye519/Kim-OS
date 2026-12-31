import { registerChecks } from './register-suite.mjs';
import { runLanKvmExtensionChecks } from './ext-lan-kvm.mjs';

registerChecks([
  ['optional modules, screenshot & LAN KVM checks', runLanKvmExtensionChecks],
]);
