#!/bin/zsh
cd "${0:A:h}"
NODE="${PROBE_NODE:-/Applications/Cindy.app/Contents/Resources/cindy-host/bin/node}"
"$NODE" -e 'const c=require("node:child_process").spawn(process.execPath,["holder.mjs"],{detached:true,stdio:"ignore"});c.unref()'
echo "等 ~/cindy-logout-probe/probe.log 里出现 READY-TO-RESTART，再从苹果菜单重启"
