import { mountDiagnosis } from './diagnosis-ui.mjs';
import {createDiagnosisClient} from './diagnosis-client.mjs';
mountDiagnosis({source:document.querySelector('meta[name="cc-auth-enabled"]')?createDiagnosisClient():null});
