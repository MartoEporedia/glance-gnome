#!/bin/bash 
# Disabilita e rimuovi                                                                                                                                                     
gnome-extensions disable glance@martorana                                                                                                                                  
rm -rf ~/.local/share/gnome-shell/extensions/glance@martorana                                                                                                              
                                                                                                                                                                           
# Copia la versione aggiornata                                                                                                                                             
cp -r /home/marco-nuv/lavori/glance-gnome ~/.local/share/gnome-shell/extensions/glance@martorana                                                                           

pkill -f "gjs.*prefs" 2>/dev/null;
                                                                                                                                                                           
# Riabilita                                                                                                                                                                
gnome-extensions enable glance@martorana
