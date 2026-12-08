-- Customer v211: small meals get the Sauces step (same sauces group as other meals), right after the Side.
-- Not changed: Chicken Nuggets and Fries (no options) and Kid's Size Kebab (already has sauces).
update public.menu_items
   set option_groups = array['kidsSide','sauces','extraMeze']
 where id in (
   'small-meals--chicken-small-meal',
   'small-meals--lamb-small-meal',
   'small-meals--mixed-meat-small-meal',
   'small-meals--chicken-skewer-small-meal',
   'small-meals--chicken-skewers-small-meal',
   'small-meals--lamb-skewer-small-meal',
   'small-meals--lamb-skewers-small-meal',
   'small-meals--mixed-skewers-small-meal'
 );
