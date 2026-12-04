import {setTimeout as delay} from 'node:timers/promises';

// Only use Cindy's published login controls. Verification codes and browser
// credentials remain in the identity provider's own interaction.
export async function visibleChallenge(page) {
  for (const id of ['login-panel-sso-verification','login-panel-verification','login-captcha-overlay']) {
    if (await page.getByTestId(id).isVisible()) return id;
  }
  return null;
}

export async function beginSso(page,org){
  const button=id=>page.getByTestId(id);
  const once=new Set();
  for(let i=0;i<60;i++){
    if(await page.evaluate(async()=> (await window.electronAPI.authInitialize()).isAuthenticated===true))break;
    const challenge=await visibleChallenge(page);
    if(challenge)return {steps:[...once],challenge};
    let step;
    if(await button('login-consent-agree').isVisible())step='login-consent-agree';
    else if(await button('login-sso-org-input').isVisible() && !once.has('org')){
      await button('login-sso-org-input').fill(org);await button('login-sso-org-continue').click();
      once.add('org');await delay(350);continue;
    }else if(await button('login-social-sso').isVisible() && !once.has('login-social-sso'))step='login-social-sso';
    else{
      const method=page.locator('[data-testid^="login-method-sso-"]:visible');
      if(await method.count()===1 && !once.has('method')){await method.click();once.add('method');}
    }
    if(step){await button(step).click();once.add(step);}
    await delay(350);
  }
  return {steps:[...once],challenge:null};
}
