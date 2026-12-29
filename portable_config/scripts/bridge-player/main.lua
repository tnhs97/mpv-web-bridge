-- Native mpv OSC. All geometry below is in logical pixels. Mouse input is
-- scoped to the bar unless a panel is open, leaving the video surface alone.
local mp = require "mp"
local draw = require "mp.assdraw"
local overlay = mp.create_osd_overlay("ass-events")
local num, str, prop = mp.get_property_number, mp.get_property, mp.get_property_native
local floor, max, min = math.floor, math.max, math.min
local function clamp(x,a,b) return max(a,min(b,x)) end
local function clock(t)
    if not t then return "--:--" end
    t = max(0,floor(t))
    return (t>=3600 and floor(t/3600)..":" or "") .. string.format("%02d:%02d",floor(t/60)%60,t%60)
end
local function clean(s)
    return mp.command_native({"escape-ass",tostring(s):gsub("%c"," "):sub(1,300)})
end
local paper, subtle, accent, ink, focus = "FFF9F6","C9B9AE","C3E474","211A15","473A30"
local w,h,scale,x,y,ass,buttons
local visible, panel, cursor, offset, filter = false,nil,1,0,""
local render, show, open, close, rows, activate
local menuKeys = {}
local section = "bridge-player-mouse"
local function rect(l,t,r,b,color,radius,alpha)
    if r<=l or b<=t then return end
    ass:new_event()
    ass:append(string.format("{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\alpha&H%s&}",color,alpha or "00"))
    ass:draw_start()
    if radius then ass:round_rect_cw(l,t,r,b,min(radius,(r-l)/2,(b-t)/2))
    else ass:rect_cw(l,t,r,b) end
    ass:draw_stop()
end
local function text(px,py,s,size,color,align,bold,clip)
    ass:new_event()
    ass:append(string.format("{\\an%d\\pos(%.1f,%.1f)\\fnSegoe UI\\fs%d\\b%d\\bord0\\shad0\\1c&H%s&%s}",
        align or 4,px,py,size,bold and 1 or 0,color or paper,
        clip and string.format("\\clip(0,0,%d,%d)",clip,h) or ""))
    ass:append(clean(s))
end
local function hit(l,t,r,b,fn)
    table.insert(buttons,{l=l,t=t,r=r,b=b,fn=fn})
    return x>=l and y>=t and x<r and y<b
end
local function click()
    if not visible then return end
    render()
    for i=#buttons,1,-1 do
        local b=buttons[i]
        if x>=b.l and y>=b.t and x<b.r and y<b.b then
            b.fn()
            show()
            return
        end
    end
    if panel then close() end
end
local function shift(n)
    if not panel then return mp.commandv("add","volume",n*-3) end
    cursor=clamp(cursor+n,1,#rows)
    render()
end
mp.set_key_bindings({
    {"MBTN_LEFT",click}, {"MBTN_LEFT_DBL",function() end},
    {"WHEEL_UP",function() shift(-1) end},{"WHEEL_DOWN",function() shift(1) end},
},section,"force")

local function hide()
    if panel or not visible then return end
    visible=false
    mp.disable_key_bindings(section)
    overlay:remove()
end
local timeout = mp.add_timeout(2.5,hide)
local function bind(key,fn)
    local id = "panel-" .. key
    menuKeys[#menuKeys+1]=id
    mp.add_forced_key_binding(key,id,fn,{repeatable=key=="UP" or key=="DOWN"})
end
close=function()
    panel=nil
    for _,key in ipairs(menuKeys) do mp.remove_key_binding(key) end
    menuKeys={}
    show()
end
local function playlistName(item)
    if item.current then return str("media-title", "Playing") end
    if item.title and item.title~="" then return item.title end
    local file=item.filename or ""
    return file:match("[?&]v=([%w_%-]+)") or file:match("([^/\\?]+)%??[^/\\]*$") or "Video"
end
local function list(kind)
    local result={}
    if kind=="queue" then
        for i,item in ipairs(prop("playlist",{})) do
            result[i]={label=playlistName(item),selected=item.current,entry=item.id,index=i-1}
        end
        return result
    end
    local trackType=kind=="subs" and "sub" or kind
    local tracks=prop("track-list",{})
    if kind=="subs" then
        table.insert(result,{label="Subtitles off",track="sid",value="no",selected=not num("sid")})
    end
    for _,tr in ipairs(tracks) do
        if tr.type==trackType then
            local name=tr.title or tr.lang or (kind=="audio" and "Audio" or "Subtitle").." "..tr.id
            table.insert(result,{label=name,detail=tr.codec,track=trackType:sub(1,1).."id",
                value=tr.id,selected=tr.selected})
        end
    end
    return result
end
local function refresh()
    rows={}
    cursor,offset=1,0
    for _,r in ipairs(list(panel)) do
        if (r.label.." "..(r.detail or "")):lower():find(filter,1,true) then
            rows[#rows+1]=r
            if r.selected then cursor=#rows end
        end
    end
end
-- Reject a stale click if IPC, another script or playback changed the list.
local function edit(r,action)
    local i=r.index
    if num("playlist/"..i.."/id")~=r.entry then refresh() return end
    if action=="play" then
        close()
        mp.commandv("playlist-play-index",i)
    elseif action=="remove" and i~=num("playlist-pos") then
        mp.commandv("playlist-remove",i)
    elseif action=="up" and i>0 then
        mp.commandv("playlist-move",i,i-1)
    elseif action=="down" and i+1<num("playlist-count") then
        mp.commandv("playlist-move",i,i+2)
    end
    if panel then
        refresh()
        for j,item in ipairs(rows) do if item.entry==r.entry then cursor=j end end
    end
end
activate=function(r)
    if not r then return end
    if r.entry then return edit(r,"play") end
    close()
    mp.set_property(r.track,tostring(r.value))
end
open=function(kind)
    if panel==kind then close() return end
    if panel then close() end
    panel,filter=kind,""
    refresh()
    bind("ESC",close)
    bind("UP",function() shift(-1) end)
    bind("DOWN",function() shift(1) end)
    bind("ENTER",function() activate(rows[cursor]) end)
    local function search(q)
        filter=q
        refresh()
        render()
    end
    bind("BS",function() search(filter:sub(1,-2)) end)
    for c in ("abcdefghijklmnopqrstuvwxyz0123456789"):gmatch(".") do
        bind(c,function() if #filter<24 then search(filter..c) end end)
    end
    show()
end
local names={queue="Playlist",audio="Audio",subs="Subtitles"}
local function panelView(bottom)
    local queue=panel=="queue"
    local left,right=max(10,w-476),w-12
    local pitch=queue and 36 or 44
    local count=max(1,min(9,floor((bottom-62)/pitch)))
    local top=bottom-50-max(1,min(count,#rows))*pitch
    local last=max(0,#rows-count)
    offset=clamp(offset,max(0,cursor-count),min(last,cursor-1))
    rect(left,top,right,bottom,ink,13,"06")
    hit(left,top,right,bottom,function() end)
    text(left+16,top+23,filter=="" and names[panel] or ("Find   "..filter),19,paper,4,true)
    text(right-48,top+23,#rows==0 and "0" or (cursor.." / "..#rows),14,subtle,6)
    local over=hit(right-41,top,right,top+42,close)
    text(right-21,top+22,"×",24,over and accent or paper,5)
    if #rows==0 then text(left+16,top+64,filter=="" and "No alternate tracks" or "No matches",16,subtle) end
    for i=offset+1,min(#rows,offset+count) do
        local r=rows[i]
        local t=top+44+(i-offset-1)*pitch
        local cy=t+pitch/2
        local hot=hit(left+5,t,right-5,t+pitch,function() activate(r) end)
        if hot or i==cursor then rect(left+6,t,right-6,t+pitch-1,focus,7) end
        if r.selected then rect(left+10,cy-9,left+13,cy+9,accent,2) end
        local detail=r.detail and r.detail~=""
        local edge=queue and right-110 or right-20
        if queue then text(left+35,cy,i,14,subtle,6) end
        text(left+(queue and 47 or 22),cy-(detail and 8 or 0),r.label,16,r.selected and accent or paper,4,true,edge)
        if detail then text(left+22,cy+10,r.detail,13,subtle,4,false,edge) end
        if queue then
            for j,a in ipairs({"up","down","remove"}) do
                if (j==1 and r.index>0) or (j==2 and r.index+1<num("playlist-count")) or (j==3 and not r.selected) then
                    local cx=right-88+(j-1)*32
                    local on=hit(cx-15,t,cx+15,t+pitch,function() edit(r,a) end)
                    text(cx,cy,({"↑","↓","×"})[j],21,on and accent or subtle,5)
                end
            end
        end
    end
    if last>0 then
        local length=count*pitch
        local t=top+44+offset*length/#rows
        rect(right-5,t,right-2,t+count*length/#rows,subtle,1)
    end
end

local function controls()
    local l,r,t=12,w-12,h-102
    local cy=t+62
    local time,duration=num("time-pos",0),num("duration")
    local seekable=prop("seekable") and duration and duration>0
    rect(l,t,r,h-12,ink,14,"0C")
    local a,b=l+18,r-18
    local function seek()
        if seekable then mp.commandv("seek",clamp((x-a)/(b-a),0,1)*duration,"absolute+exact") end
    end
    local hovering=hit(a,t+5,b,t+35,seek) and seekable
    local width=hovering and 4 or 2
    local pos=seekable and a+(b-a)*clamp(time/duration,0,1) or a
    rect(a,t+20-width,b,t+20+width,focus,width)
    rect(a,t+20-width,pos,t+20+width,accent,width)
    if seekable then rect(pos-5,t+15,pos+5,t+25,accent,5) end
    if hovering and not panel then
        local cx=clamp(x,55,w-55)
        rect(cx-42,t-36,cx+42,t-5,ink,7)
        text(cx,t-21,clock(duration*(x-a)/(b-a)),16,paper,5,true)
    end
    local function button(cx,size,label,fn,on,primary)
        local hover=hit(cx-size/2,cy-18,cx+size/2,cy+18,fn)
        if hover or on or primary then
            rect(cx-size/2,cy-17,cx+size/2,cy+17,primary and (hover and paper or accent) or focus,9)
        end
        text(cx,cy,label,primary and 19 or 16,primary and ink or (on or hover) and accent or paper,5,true)
    end
    button(l+33,42,prop("pause") and "▶" or "Ⅱ",function() mp.commandv("cycle","pause") end,false,true)
    local count=num("playlist-count",0)
    local start=l+66
    if count>1 and w>=680 then
        button(start+15,32,"|◀",function() mp.commandv("playlist-prev","weak") end)
        button(start+52,32,"▶|",function() mp.commandv("playlist-next","weak") end)
        start=start+80
    end
    text(start,cy,clock(time)..(w>=655 and (seekable and "   /   "..clock(duration) or "   LIVE") or ""),16,subtle)
    local z=r-26
    button(z,38,"",function() mp.commandv("cycle","fullscreen") end)
    local dir=prop("fullscreen") and -1 or 1
    for _,dx in ipairs({-1,1}) do
        for _,dy in ipairs({-1,1}) do
            local u,v=z+dx*(dir==1 and 8 or 3),cy+dy*(dir==1 and 7 or 2)
            local ex,ey=u-dx*dir*5,v-dy*dir*5
            rect(min(u,ex)-1,v-1,max(u,ex)+1,v+1,paper)
            rect(u-1,min(v,ey)-1,u+1,max(v,ey)+1,paper)
        end
    end
    z=z-56
    button(z,66,count>1 and ("List "..count) or "List",function() open("queue") end,panel=="queue")
    z=z-59
    button(z,44,"CC",function() open("subs") end,panel=="subs")
    z=z-57
    button(z,64,"Audio",function() open("audio") end,panel=="audio")
    if z-start>236 then
        local volume=num("volume",100)
        button(z-78,64,prop("mute") and "Muted" or floor(volume+0.5).."%",function() mp.commandv("cycle","mute") end,prop("mute"))
        if z-start>322 then
            local v=z-194
            rect(v,cy-2,v+76,cy+2,focus,2)
            rect(v,cy-2,v+76*clamp(volume/100,0,1),cy+2,subtle,2)
            hit(v,cy-15,v+76,cy+15,function()
                mp.set_property_number("volume",100*clamp((x-v)/76,0,1))
                mp.set_property_bool("mute",false)
            end)
        end
    end
    if panel then panelView(t-8) end
end

render=function()
    if not visible then return end
    local width,height=mp.get_osd_size()
    if not width or width<1 or height<1 then return end
    scale=min(width/480,height/230, max(1,height/850))
    w,h=floor(width/scale),floor(height/scale)
    local mouse=prop("mouse-pos",{})
    x,y=(mouse.x or -1)/scale,(mouse.y or -1)/scale
    ass,buttons=draw.ass_new(),{}
    controls()
    mp.set_mouse_area(0,panel and 0 or floor((h-102)*scale),width,height,section)
    mp.enable_key_bindings(section)
    overlay.res_x,overlay.res_y=w,h
    overlay.data=ass.text
    overlay:update()
end
show=function()
    visible=true
    timeout:kill()
    render()
    if not panel and (not h or not y or y<h-102) then timeout:resume() end
end
mp.observe_property("osd-dimensions","native",function() render() end)
mp.observe_property("playlist","native",function()
    if panel=="queue" then refresh() end
    render()
end)
mp.register_event("start-file",function() if panel then close() end end)
mp.register_event("file-loaded",show)
-- Avoid rebuilding the OSD for every mouse event on high-polling devices.
local redraw=mp.add_timeout(1/60,show)
redraw:kill()
mp.observe_property("mouse-pos","native",function(_,p)
    if p and p.hover then
        if not redraw:is_enabled() then redraw:resume() end
    elseif not panel then
        redraw:kill()
        hide()
    end
end)
mp.add_periodic_timer(0.25,function() if visible then render() end end)
mp.add_key_binding("Alt+a","audio-menu",function() open("audio") end)
mp.add_key_binding("Alt+p","playlist-menu",function() open("queue") end)
mp.register_script_message("show-controls",show)
