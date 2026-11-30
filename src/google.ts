import {JWT} from 'google-auth-library';
import {createPrivateKey} from 'node:crypto';
import {type Json} from './core';
export function serviceAccount(credentials:Json,scope:string):JWT {
    if (credentials.type!=='service_account' || typeof credentials.client_email!=='string' || typeof credentials.private_key!=='string')
        throw new Error('Expected configured Google service-account credentials');
    if (createPrivateKey(credentials.private_key).asymmetricKeyType!=='rsa') throw new Error('Expected an RSA service-account key');
    return new JWT({email:credentials.client_email,key:credentials.private_key,scopes:[scope]});
}
