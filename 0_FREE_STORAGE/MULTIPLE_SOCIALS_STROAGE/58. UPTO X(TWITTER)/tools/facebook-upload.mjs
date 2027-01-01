import {uploadFacebook} from '../src/services/facebook/facebook.service.js';
try{
 const result=await uploadFacebook({jobId:process.argv[2]});
 if(result.disabled)console.log('FACEBOOK_UPLOAD_ENABLED is off');
}catch(err){console.error('[FACEBOOK]',err.message);process.exitCode=1}
